/**
 * LinkedIn detection poller (D11, tasks.md § 8.5).
 *
 * A slow background loop (30–60 min jitter, only inside the send window,
 * only while automation is enabled) that reads LinkedIn state through the
 * MCP client and funnels findings into the same event log + state machine
 * the Gmail notification poller uses. Passes per cycle:
 *
 *   R. Reconciliation (Dec 20 2026, primary acceptance path) — ONE read of
 *      LinkedIn's own Sent-invitations ledger covers EVERY in-flight
 *      contact: still listed → confirmed pending (no profile visit);
 *      missing → a targeted profile read decides acceptance
 *      (`via: 'sent_reconciliation'`) vs `linkedin_send_unverified`
 *      (expired / withdrawn / never actually sent — the silent-drain
 *      class); an automation-SKIPPED contact present in the ledger is
 *      auto-corrected to CONNECT_SENT (user dismissals never are). The
 *      ledger read is fail-closed: an unrecognized page falls back to
 *      pass A, never reads as "nothing pending".
 *   A. Acceptance fallback — contacts in CONNECT_SENT: re-read the profile
 *      and parse the connection degree. "1st" → `linkedin_acceptance_detected
 *      { via: 'linkedin_mcp' }` → CONNECTED → DM auto-draft (same inline
 *      draft + reconciler safety net as the Gmail path). Runs only when the
 *      ledger read was unusable.
 *   B. Thread ids — contacts in DM_SENT without a stored thread id: one
 *      `get_inbox` call, match click-derived conversation references to
 *      contact names, persist `linkedin_thread_id`.
 *   C. Replies — contacts in DM_SENT with a thread id: `get_conversation`
 *      by thread id (direct navigation, no inbox enumeration), parse for an
 *      inbound message after our last send → `reply_received { channel:
 *      'linkedin', via: 'mcp_inbox', snippet, threadId, threadSnapshot }`
 *      → REPLIED. The snapshot feeds the Responses tab (§ 8.8).
 *
 * Reply attribution needs BOTH display names. The user's is resolved once
 * from the live session (`get_my_profile`) into the
 * `linkedin.self_display_name` setting — never guessed; while unresolved,
 * the reply pass is skipped loudly rather than risking misattribution.
 *
 * Dedupe with the Gmail path: both signals drive the same state machine,
 * which tolerates either arriving first — a second acceptance/reply for the
 * same contact is an idempotent no-op (no duplicate event appended), same
 * rule the Gmail poller ships (phase-5.3c).
 *
 * Guardrails: checkpoint-classed failures trip the shared circuit breaker
 * (pausing sends AND polling — one bad session stops everything). Per-cycle
 * page-visit caps keep a big backlog from turning a poll into a crawl.
 */

import type { EventRow, LinkedinStatus } from '@hired/types';
import {
  isWithinWindow,
  parseSendWindow,
} from '../core/automationWindows.js';
import { makeEvent } from '../core/events.js';
import {
  extractDisplayNameFromProfile,
  getSection,
  parseConversationForReply,
  parseInboxThreadRefs,
  parseProfileDegree,
} from '../core/linkedinMcpParsers.js';
import { extractLinkedInSlug } from '../core/linkedinNotificationParser.js';
import {
  canApplyLinkedinEvent,
  nextLinkedinStatus,
} from '../core/stateMachines.js';
import {
  computeWatchState,
  THREAD_WATCH_EVENT_TYPES,
} from '../core/threadWatch.js';
import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import * as settingRepo from '../db/repositories/setting.repo.js';
import { logger } from '../logger.js';
import { autoDraftDmForContact } from './dmDraftRenderer.js';
import { detectAndDraftNudges } from './conversationNudge.js';
import { detectAndDraftFollowups } from './followups.js';
import { sweepExpiredOutreach } from './outreachExpiry.js';
import { backfillUnclassified, classifyAndRecord } from './replyClassifier.js';
import { automationScheduler } from './linkedinAutomation.js';
import {
  classifyToolError,
  getLinkedInMcp,
  LinkedInMcpUnavailableError,
  SentInvitationsResultSchema,
} from './linkedinMcp.js';
import { SETTING_KEYS } from './settingsSeeder.js';

// ─── tunables ────────────────────────────────────────────────────────────────

const POLL_MIN_MS = 30 * 60_000;
const POLL_MAX_MS = 60 * 60_000;
/** Recheck cadence while the cycle can't run (disabled / outside window). */
const RECHECK_MS = 10 * 60_000;
const FIRST_TICK_DELAY_MS = 90_000; // let boot + seeding settle

/** Page-visit budgets per cycle — polling must stay light (D11 pacing). */
const MAX_PROFILE_CHECKS = 3;
const MAX_CONVERSATION_CHECKS = 5;
const INBOX_LIMIT = 20;
/** Profile confirmations for ledger-absent contacts per cycle. Absences are
 *  rare (an acceptance or an expiry), so this is normally 0-2 visits; the
 *  cap bounds the burst after a long offline gap. */
const MAX_ABSENCE_CHECKS = 3;
/** Watched REPLIED threads re-read per cycle (Dec 25 2026 watch policy —
 *  the watched set is naturally small: positive, active conversations). */
const MAX_WATCH_CHECKS = 2;
/** Re-flag an unverified send at most once a day — the queue UI shows the
 *  latest flag; appending one per 30-60 min cycle is log spam. */
const UNVERIFIED_REFLAG_MS = 24 * 60 * 60_000;

/** Thread snapshots are event payload (JSONB) — cap so one chatty thread
 *  can't bloat the log. 20k chars ≈ a very long conversation. */
const SNAPSHOT_MAX_CHARS = 20_000;

const DEFAULT_SEND_WINDOW = '09:30-19:30';

// ─── injectable dependencies ─────────────────────────────────────────────────

/** The contact fields the poller touches (a subset of the repo's Contact). */
export interface PollerContact {
  readonly id: number;
  readonly runId: number;
  readonly name: string;
  readonly linkedinUrl: string | null;
  readonly linkedinStatus: LinkedinStatus;
  readonly linkedinThreadId: string | null;
}

export interface PollerMcp {
  getPersonProfile(username: string): Promise<unknown>;
  getMyProfile(): Promise<unknown>;
  getInbox(limit: number): Promise<unknown>;
  getConversation(selector: { threadId: string }): Promise<unknown>;
  /** LinkedIn's Sent-invitations ledger (reconciliation ground truth). */
  getSentInvitations(): Promise<unknown>;
}

export interface PollerDeps {
  readonly getSetting: (key: string) => Promise<string | null>;
  readonly setSetting: (key: string, value: string) => Promise<void>;
  readonly listByLinkedinStatus: (
    status: LinkedinStatus,
  ) => Promise<readonly PollerContact[]>;
  readonly appendEvent: (
    contactId: number,
    event: Parameters<typeof eventRepo.append>[1],
  ) => Promise<unknown>;
  readonly updateLinkedinStatus: (
    contactId: number,
    status: LinkedinStatus,
  ) => Promise<void>;
  readonly updateLinkedinThreadId: (
    contactId: number,
    threadId: string,
  ) => Promise<void>;
  /** Render + persist the DM draft after an acceptance (reuses the Gmail
   *  path's renderer; takes the full contact row). */
  readonly autoDraftDm: (contactId: number) => Promise<unknown>;
  readonly getMcp: () => PollerMcp | null;
  readonly tripBreaker: (reason: string) => Promise<void>;
  /** Draft due follow-ups (§ 8.7). Pure DB work; returns the drafted count. */
  readonly detectFollowups: (now: Date) => Promise<number>;
  /** Draft due contextual nudges (Dec 25 2026). DB + LLM; returns count. */
  readonly detectNudges: (now: Date) => Promise<number>;
  /** Classify a freshly detected reply (Phase 6). Must never throw. */
  readonly classifyReply: (contactId: number, text: string) => Promise<unknown>;
  /** Classify replied-but-unclassified backlog (Phase 6). Returns count. */
  readonly backfillClassifications: () => Promise<number>;
  /** Expire long-dead outreach (lifecycle hygiene). Pure DB work. */
  readonly sweepExpired: (now: Date) => Promise<{
    connectsExpired: number;
    repliesExpired: number;
  }>;
  /** Event streams for reconciliation: skip-origin checks (queue_skipped
   *  via) and unverified-flag dedup. */
  readonly listEventsByContactsAndTypes: (
    contactIds: readonly number[],
    eventTypes: readonly string[],
  ) => Promise<readonly EventRow[]>;
  readonly now?: () => Date;
  readonly random?: () => number;
}

function defaultDeps(): PollerDeps {
  return {
    getSetting: async (key) => (await settingRepo.get(key))?.value ?? null,
    setSetting: async (key, value) => {
      await settingRepo.set(key, value);
    },
    listByLinkedinStatus: contactRepo.listByLinkedinStatus,
    appendEvent: (contactId, event) => eventRepo.append(contactId, event),
    updateLinkedinStatus: contactRepo.updateLinkedinStatus,
    updateLinkedinThreadId: contactRepo.updateLinkedinThreadId,
    autoDraftDm: async (contactId) => {
      const contact = await contactRepo.getById(contactId);
      if (!contact) return null;
      return autoDraftDmForContact(contact);
    },
    getMcp: getLinkedInMcp,
    tripBreaker: (reason) => automationScheduler.tripBreaker(reason),
    detectFollowups: detectAndDraftFollowups,
    detectNudges: detectAndDraftNudges,
    classifyReply: (contactId, text) => classifyAndRecord(contactId, text),
    backfillClassifications: () => backfillUnclassified(),
    sweepExpired: (now) => sweepExpiredOutreach(now),
    listEventsByContactsAndTypes: (ids, types) =>
      eventRepo.listByContactsAndTypes(ids, types),
  };
}

// ─── cycle result (what happened and why — for tests + logs) ────────────────

export interface PollCycleResult {
  readonly kind:
    | 'disabled'
    | 'outside_window'
    | 'mcp_unavailable'
    | 'breaker_tripped'
    | 'completed';
  readonly acceptances: number;
  readonly replies: number;
  readonly threadIdsResolved: number;
  readonly followupsDrafted?: number;
  readonly classified?: number;
  readonly expired?: number;
  /** Reconciliation pass (Dec 20 2026): whether the sent-ledger read was
   *  usable this cycle, sends flagged unverified, false skips corrected. */
  readonly ledgerUsed?: boolean;
  readonly unverifiedFlagged?: number;
  readonly skipsCorrected?: number;
  /** Watched REPLIED threads whose stored view changed this cycle. */
  readonly watchRefreshed?: number;
  readonly reason?: string;
}

/** Thrown internally to abort a cycle when a checkpoint-class failure hits. */
class BreakerTrippedSignal extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/**
 * Rotate a list so iteration resumes AFTER the cursor id, wrapping around.
 * The per-cycle page-visit caps otherwise starve newer contacts: with 9
 * pending connects and a budget of 3, oldest-first checked the same 3 every
 * cycle and contact 124 was never visited (observed live, § 8.9 drill).
 */
export function rotateFromCursor<T extends { readonly id: number }>(
  items: readonly T[],
  cursorId: number | null,
): T[] {
  if (cursorId === null || items.length === 0) return [...items];
  const start = items.findIndex((item) => item.id > cursorId);
  if (start <= 0) return [...items]; // cursor past the end (or at start): wrap
  return [...items.slice(start), ...items.slice(0, start)];
}

// ─── the poller ──────────────────────────────────────────────────────────────

export class LinkedInMcpPoller {
  private readonly deps: PollerDeps;
  private readonly now: () => Date;
  private readonly random: () => number;
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private ticking = false;

  constructor(deps?: Partial<PollerDeps>) {
    this.deps = { ...defaultDeps(), ...deps };
    this.now = this.deps.now ?? (() => new Date());
    this.random = this.deps.random ?? Math.random;
  }

  // ── gates ──

  private async isEnabled(): Promise<boolean> {
    return (
      (await this.deps.getSetting(SETTING_KEYS.linkedinAutomationEnabled)) ===
      'true'
    );
  }

  private async withinWindow(): Promise<boolean> {
    const raw =
      (await this.deps.getSetting(SETTING_KEYS.linkedinSendWindow)) ??
      DEFAULT_SEND_WINDOW;
    const window = parseSendWindow(raw) ?? parseSendWindow(DEFAULT_SEND_WINDOW);
    return window ? isWithinWindow(this.now(), window) : true;
  }

  // ── MCP error funnel: unavailable aborts quietly, checkpoint trips ──

  private async guardMcpError(err: unknown, context: string): Promise<'retriable'> {
    if (err instanceof LinkedInMcpUnavailableError) throw err;
    const classified = classifyToolError(err);
    if (classified.outcome === 'checkpoint') {
      const reason = `poll (${context}): [checkpoint] ${classified.reason}`;
      await this.deps.tripBreaker(reason);
      throw new BreakerTrippedSignal(reason);
    }
    logger.warn(
      { err, context },
      'linkedin poll: tool call failed; will retry next cycle',
    );
    return 'retriable';
  }

  // ── pass R: sent-ledger reconciliation (primary acceptance path) ──

  /**
   * Diff LinkedIn's own Sent-invitations ledger against our in-flight book.
   *
   * One page read covers every CONNECT_SENT contact (vs one profile visit
   * each in pass A), and it is the only pass that can see the silent-drain
   * class: an invite our DB believes is pending that LinkedIn does not
   * list, or an invite LinkedIn lists for a contact we recorded as skipped.
   *
   * Fail-closed rules:
   * - an unrecognized ledger page → `ledgerUsed: false`, caller falls back
   *   to pass A; absence is NEVER inferred from a failed read.
   * - an incomplete ledger (fewer cards parsed than LinkedIn advertises) →
   *   presence is still trusted, absence inference is skipped this cycle.
   * - absence alone never flips state: a targeted profile read decides
   *   acceptance vs unverified.
   */
  private async reconciliationPass(mcp: PollerMcp): Promise<{
    acceptances: number;
    unverifiedFlagged: number;
    skipsCorrected: number;
    ledgerUsed: boolean;
  }> {
    const nothing = {
      acceptances: 0,
      unverifiedFlagged: 0,
      skipsCorrected: 0,
      ledgerUsed: false,
    };
    const pending = await this.deps.listByLinkedinStatus('CONNECT_SENT');
    const skipped = await this.deps.listByLinkedinStatus('SKIPPED');
    if (pending.length === 0 && skipped.length === 0) {
      // Nothing in flight and nothing to correct — don't spend the page read.
      return { ...nothing, ledgerUsed: true };
    }

    let raw: unknown;
    try {
      raw = await mcp.getSentInvitations();
    } catch (err) {
      await this.guardMcpError(err, 'sent-invitations ledger read');
      return nothing;
    }
    const parsed = SentInvitationsResultSchema.safeParse(raw);
    if (!parsed.success) {
      logger.warn(
        { issues: parsed.error.issues },
        'linkedin poll: sent-invitations result failed validation — falling back to profile rotation',
      );
      return nothing;
    }
    const ledger = parsed.data;
    if (ledger.status === 'unrecognized_page') {
      logger.warn(
        { url: ledger.url, textHead: ledger.page_text_head?.slice(0, 120) },
        'linkedin poll: sent-invitations page unrecognized (fail closed) — falling back to profile rotation',
      );
      return nothing;
    }

    const slugSet = new Set<string>();
    const nameSet = new Set<string>();
    for (const inv of ledger.invitations) {
      const slugMatch = inv.profile_path?.match(/\/in\/([^/]+)\//);
      if (slugMatch?.[1]) slugSet.add(slugMatch[1].toLowerCase());
      if (inv.name) nameSet.add(inv.name.trim().toLowerCase());
    }
    const inLedger = (contact: PollerContact): boolean => {
      const slug = contact.linkedinUrl
        ? extractLinkedInSlug(contact.linkedinUrl)
        : null;
      if (slug && slugSet.has(slug.toLowerCase())) return true;
      return nameSet.has(contact.name.trim().toLowerCase());
    };

    const advertised = ledger.advertised_count;
    const complete =
      ledger.status === 'empty' ||
      advertised === null ||
      advertised === undefined ||
      ledger.invitations.length >= advertised;

    let acceptances = 0;
    let unverifiedFlagged = 0;
    let skipsCorrected = 0;

    // 1) CONNECT_SENT contacts missing from the ledger → something changed.
    const absent = pending.filter((c) => !inLedger(c));
    if (!complete && absent.length > 0) {
      logger.warn(
        {
          absent: absent.length,
          parsed: ledger.invitations.length,
          advertised,
        },
        'linkedin poll: sent ledger incomplete — absence inference skipped this cycle',
      );
    } else if (absent.length > 0) {
      const priorFlags = await this.deps.listEventsByContactsAndTypes(
        absent.map((c) => c.id),
        ['linkedin_send_unverified'],
      );
      const lastFlagAtMs = new Map<number, number>();
      for (const e of priorFlags) {
        const at = new Date(e.createdAt).getTime();
        const prev = lastFlagAtMs.get(e.contactId) ?? 0;
        if (at > prev) lastFlagAtMs.set(e.contactId, at);
      }

      const targets = absent.slice(0, MAX_ABSENCE_CHECKS);
      if (absent.length > targets.length) {
        logger.info(
          { deferred: absent.length - targets.length },
          'linkedin poll: more ledger-absent contacts than the per-cycle budget — rest next cycle',
        );
      }
      for (const contact of targets) {
        const username = contact.linkedinUrl
          ? extractLinkedInSlug(contact.linkedinUrl)
          : null;
        if (!username) continue;

        let profile: unknown;
        try {
          profile = await mcp.getPersonProfile(username);
        } catch (err) {
          await this.guardMcpError(
            err,
            `reconciliation profile check for contact ${contact.id}`,
          );
          continue;
        }
        const text = getSection(profile, 'main_profile');
        const degree = text ? parseProfileDegree(text) : null;

        if (degree === 'first') {
          const event = makeEvent('linkedin_acceptance_detected', {
            via: 'sent_reconciliation',
            mcpStatus: 'ledger_absent_profile_1st_degree',
          });
          if (!canApplyLinkedinEvent(contact.linkedinStatus, event)) continue;
          const next = nextLinkedinStatus(contact.linkedinStatus, event);
          if (next === contact.linkedinStatus) continue;
          await this.deps.appendEvent(contact.id, event);
          await this.deps.updateLinkedinStatus(contact.id, next);
          acceptances += 1;
          logger.info(
            { contactId: contact.id },
            'linkedin poll: acceptance detected via sent-ledger reconciliation',
          );
          await this.deps.autoDraftDm(contact.id).catch((err: unknown) => {
            logger.warn(
              { err, contactId: contact.id },
              'linkedin poll: post-acceptance DM auto-draft failed',
            );
          });
        } else {
          const lastFlag = lastFlagAtMs.get(contact.id) ?? 0;
          if (this.now().getTime() - lastFlag < UNVERIFIED_REFLAG_MS) continue;
          await this.deps.appendEvent(
            contact.id,
            makeEvent('linkedin_send_unverified', {
              via: 'sent_reconciliation',
              reason: 'missing_from_sent_ledger',
              ...(degree ? { profileDegree: degree } : {}),
            }),
          );
          unverifiedFlagged += 1;
          logger.warn(
            { contactId: contact.id, degree },
            'linkedin poll: CONNECT_SENT contact missing from the sent ledger and not 1st-degree — flagged unverified',
          );
        }
      }
    }

    // 2) SKIPPED contacts PRESENT in the ledger → the skip was false
    //    (Dec 17-19 silent-drain class). Only automation skips are
    //    corrected; a user dismissal stands whatever LinkedIn shows.
    const skippedInLedger = skipped.filter((c) => inLedger(c));
    if (skippedInLedger.length > 0) {
      const skipEvents = await this.deps.listEventsByContactsAndTypes(
        skippedInLedger.map((c) => c.id),
        ['queue_skipped'],
      );
      // Chronological per contact — the LAST skip decides the origin.
      const latestSkipByContact = new Map<number, EventRow>();
      for (const e of skipEvents) latestSkipByContact.set(e.contactId, e);

      for (const contact of skippedInLedger) {
        const lastSkip = latestSkipByContact.get(contact.id);
        const viaValue = lastSkip?.payload['via'];
        if (viaValue !== 'linkedin_mcp') {
          logger.info(
            { contactId: contact.id },
            'linkedin poll: user-dismissed contact has a live invite on LinkedIn — leaving dismissed',
          );
          continue;
        }
        const event = makeEvent('linkedin_connect_sent', {
          via: 'sent_reconciliation',
          mcpStatus: 'ledger_present',
        });
        if (!canApplyLinkedinEvent(contact.linkedinStatus, event)) continue;
        const next = nextLinkedinStatus(contact.linkedinStatus, event);
        await this.deps.appendEvent(contact.id, event);
        await this.deps.updateLinkedinStatus(contact.id, next);
        skipsCorrected += 1;
        logger.warn(
          { contactId: contact.id },
          'linkedin poll: automation-skipped contact HAS a pending invite on LinkedIn — corrected to CONNECT_SENT',
        );
      }
    }

    return { acceptances, unverifiedFlagged, skipsCorrected, ledgerUsed: true };
  }

  // ── pass A: acceptance detection (fallback when the ledger is unusable) ──

  private async acceptancePass(mcp: PollerMcp): Promise<number> {
    const all = await this.deps.listByLinkedinStatus('CONNECT_SENT');
    const cursorRaw = await this.deps.getSetting(
      SETTING_KEYS.linkedinPollAcceptanceCursor,
    );
    const cursor = cursorRaw ? Number.parseInt(cursorRaw, 10) : null;
    const targets = rotateFromCursor(
      all,
      Number.isFinite(cursor) ? cursor : null,
    ).slice(0, MAX_PROFILE_CHECKS);
    const lastTarget = targets[targets.length - 1];
    if (lastTarget) {
      await this.deps.setSetting(
        SETTING_KEYS.linkedinPollAcceptanceCursor,
        String(lastTarget.id),
      );
    }
    let found = 0;

    for (const contact of targets) {
      const username = contact.linkedinUrl
        ? extractLinkedInSlug(contact.linkedinUrl)
        : null;
      if (!username) {
        logger.warn(
          { contactId: contact.id },
          'linkedin poll: CONNECT_SENT contact without usable username — cannot check acceptance',
        );
        continue;
      }

      let profile: unknown;
      try {
        profile = await mcp.getPersonProfile(username);
      } catch (err) {
        await this.guardMcpError(err, `acceptance check for contact ${contact.id}`);
        continue;
      }

      const text = getSection(profile, 'main_profile');
      if (!text) {
        logger.warn(
          { contactId: contact.id, username },
          'linkedin poll: profile read returned no main_profile section',
        );
        continue;
      }

      const degree = parseProfileDegree(text);
      if (degree !== 'first') {
        logger.debug(
          { contactId: contact.id, degree },
          'linkedin poll: no acceptance yet',
        );
        continue;
      }

      const event = makeEvent('linkedin_acceptance_detected', {
        via: 'linkedin_mcp',
        mcpStatus: 'profile_1st_degree',
      });
      if (!canApplyLinkedinEvent(contact.linkedinStatus, event)) continue;
      const next = nextLinkedinStatus(contact.linkedinStatus, event);
      if (next === contact.linkedinStatus) continue; // dup signal — no-op

      await this.deps.appendEvent(contact.id, event);
      await this.deps.updateLinkedinStatus(contact.id, next);
      found += 1;
      logger.info(
        { contactId: contact.id },
        'linkedin poll: acceptance detected via profile re-read',
      );
      // Inline DM auto-draft, same as the Gmail acceptance path. Non-fatal —
      // the boot/tick reconciler heals a miss.
      await this.deps.autoDraftDm(contact.id).catch((err: unknown) => {
        logger.warn(
          { err, contactId: contact.id },
          'linkedin poll: post-acceptance DM auto-draft failed',
        );
      });
    }
    return found;
  }

  // ── self display name (needed for reply attribution) ──

  private async resolveSelfName(mcp: PollerMcp): Promise<string | null> {
    const stored = await this.deps.getSetting(
      SETTING_KEYS.linkedinSelfDisplayName,
    );
    if (stored) return stored;

    let profile: unknown;
    try {
      profile = await mcp.getMyProfile();
    } catch (err) {
      await this.guardMcpError(err, 'self display-name resolution');
      return null;
    }
    const text = getSection(profile, 'main_profile');
    const name = text ? extractDisplayNameFromProfile(text) : null;
    if (!name) {
      logger.warn(
        'linkedin poll: could not resolve own display name — reply detection skipped this cycle (set linkedin.self_display_name manually to unblock)',
      );
      return null;
    }
    await this.deps.setSetting(SETTING_KEYS.linkedinSelfDisplayName, name);
    logger.info({ name }, 'linkedin poll: resolved own display name');
    return name;
  }

  // ── pass B: thread-id resolution ──

  private async threadIdPass(
    mcp: PollerMcp,
    dmSent: readonly PollerContact[],
  ): Promise<{ resolved: number; threadIds: Map<number, string> }> {
    const threadIds = new Map<number, string>();
    for (const c of dmSent) {
      if (c.linkedinThreadId) threadIds.set(c.id, c.linkedinThreadId);
    }

    const missing = dmSent.filter((c) => !c.linkedinThreadId);
    if (missing.length === 0) return { resolved: 0, threadIds };

    let inbox: unknown;
    try {
      inbox = await mcp.getInbox(INBOX_LIMIT);
    } catch (err) {
      await this.guardMcpError(err, 'inbox read for thread-id resolution');
      return { resolved: 0, threadIds };
    }

    const refs = parseInboxThreadRefs(
      (inbox as { references?: unknown }).references,
    );
    const byName = new Map<string, string>();
    for (const ref of refs) {
      // First occurrence wins — the inbox is newest-first, and the newest
      // thread with that person is the one our DM lives in.
      const key = ref.participantName.toLowerCase();
      if (!byName.has(key)) byName.set(key, ref.threadId);
    }

    let resolved = 0;
    for (const contact of missing) {
      const threadId = byName.get(contact.name.trim().toLowerCase());
      if (!threadId) continue;
      await this.deps.updateLinkedinThreadId(contact.id, threadId);
      threadIds.set(contact.id, threadId);
      resolved += 1;
      logger.info(
        { contactId: contact.id, threadId },
        'linkedin poll: thread id resolved from inbox',
      );
    }
    return { resolved, threadIds };
  }

  // ── pass C: reply detection ──

  private async replyPass(
    mcp: PollerMcp,
    dmSent: readonly PollerContact[],
    threadIds: ReadonlyMap<number, string>,
    selfName: string,
  ): Promise<number> {
    const withThread = dmSent.filter((c) => threadIds.has(c.id));
    const cursorRaw = await this.deps.getSetting(
      SETTING_KEYS.linkedinPollReplyCursor,
    );
    const cursor = cursorRaw ? Number.parseInt(cursorRaw, 10) : null;
    const targets = rotateFromCursor(
      withThread,
      Number.isFinite(cursor) ? cursor : null,
    ).slice(0, MAX_CONVERSATION_CHECKS);
    const lastTarget = targets[targets.length - 1];
    if (lastTarget) {
      await this.deps.setSetting(
        SETTING_KEYS.linkedinPollReplyCursor,
        String(lastTarget.id),
      );
    }
    let found = 0;

    for (const contact of targets) {
      const threadId = threadIds.get(contact.id);
      if (!threadId) continue;

      let conv: unknown;
      try {
        conv = await mcp.getConversation({ threadId });
      } catch (err) {
        await this.guardMcpError(err, `conversation read for contact ${contact.id}`);
        continue;
      }

      const text = getSection(conv, 'conversation');
      if (!text) {
        logger.warn(
          { contactId: contact.id, threadId },
          'linkedin poll: conversation read returned no text',
        );
        continue;
      }

      const parse = parseConversationForReply(text, contact.name, selfName);
      if (!parse.inbound) {
        logger.debug(
          { contactId: contact.id, reason: parse.reason },
          'linkedin poll: no new inbound message',
        );
        continue;
      }

      const event = makeEvent('reply_received', {
        channel: 'linkedin',
        snippet: parse.snippet,
        via: 'mcp_inbox',
        threadId,
        threadSnapshot: text.slice(0, SNAPSHOT_MAX_CHARS),
      });
      if (!canApplyLinkedinEvent(contact.linkedinStatus, event)) continue;
      const next = nextLinkedinStatus(contact.linkedinStatus, event);
      if (next === contact.linkedinStatus) continue; // already REPLIED

      await this.deps.appendEvent(contact.id, event);
      await this.deps.updateLinkedinStatus(contact.id, next);
      found += 1;
      logger.info(
        { contactId: contact.id, threadId },
        'linkedin poll: reply detected via MCP inbox',
      );
      // Inline classification (Phase 6). Non-fatal by contract — a Gemini
      // outage leaves the contact unclassified for the backfill pass.
      await this.deps.classifyReply(contact.id, parse.snippet);
    }
    return found;
  }

  // ── pass W: watched-thread refresh (Dec 25 2026) ──

  /**
   * Re-read watched REPLIED threads so the conversation stays live after
   * the first reply: a new inbound message appends a fresh `reply_received`
   * (snapshot + snippet + inline classification); a change on OUR side only
   * appends `thread_snapshot_updated` so the Responses tab shows her own
   * sent messages too (the Sathya gap). Which threads are watched is the
   * locked policy in core/threadWatch.ts; the per-cycle budget rotates.
   */
  private async watchPass(
    mcp: PollerMcp,
    selfName: string | null,
  ): Promise<number> {
    const replied = await this.deps.listByLinkedinStatus('REPLIED');
    const withThread = replied.filter((c) => c.linkedinThreadId);
    if (withThread.length === 0) return 0;

    const events = await this.deps.listEventsByContactsAndTypes(
      withThread.map((c) => c.id),
      [...THREAD_WATCH_EVENT_TYPES, 'thread_snapshot_updated'],
    );
    const byContact = new Map<number, EventRow[]>();
    for (const e of events) {
      const list = byContact.get(e.contactId) ?? [];
      list.push(e);
      byContact.set(e.contactId, list);
    }

    const watched = withThread.filter(
      (c) => computeWatchState(byContact.get(c.id) ?? [], this.now()).watched,
    );
    if (watched.length === 0) return 0;

    const cursorRaw = await this.deps.getSetting(
      SETTING_KEYS.linkedinPollWatchCursor,
    );
    const cursor = cursorRaw ? Number.parseInt(cursorRaw, 10) : null;
    const targets = rotateFromCursor(
      watched,
      Number.isFinite(cursor) ? cursor : null,
    ).slice(0, MAX_WATCH_CHECKS);
    const lastTarget = targets[targets.length - 1];
    if (lastTarget) {
      await this.deps.setSetting(
        SETTING_KEYS.linkedinPollWatchCursor,
        String(lastTarget.id),
      );
    }

    let refreshed = 0;
    for (const contact of targets) {
      const threadId = contact.linkedinThreadId;
      if (!threadId) continue;

      let conv: unknown;
      try {
        conv = await mcp.getConversation({ threadId });
      } catch (err) {
        await this.guardMcpError(err, `watch refresh for contact ${contact.id}`);
        continue;
      }
      const text = getSection(conv, 'conversation');
      if (!text) continue;
      const snapshot = text.slice(0, SNAPSHOT_MAX_CHARS);

      // Latest stored snapshot + latest inbound snippet, from either event.
      let storedSnapshot: string | null = null;
      let lastSnippet: string | null = null;
      for (const e of byContact.get(contact.id) ?? []) {
        if (e.eventType === 'reply_received') {
          const p = e.payload as { threadSnapshot?: string; snippet?: string };
          if (typeof p.threadSnapshot === 'string') storedSnapshot = p.threadSnapshot;
          if (typeof p.snippet === 'string') lastSnippet = p.snippet;
        } else if (e.eventType === 'thread_snapshot_updated') {
          const p = e.payload as { threadSnapshot?: string };
          if (typeof p.threadSnapshot === 'string') storedSnapshot = p.threadSnapshot;
        }
      }
      if (storedSnapshot !== null && storedSnapshot.trim() === snapshot.trim()) {
        continue; // nothing new
      }

      const parse = selfName
        ? parseConversationForReply(text, contact.name, selfName)
        : { inbound: false as const, snippet: '', reason: 'no self name' };

      if (parse.inbound && parse.snippet && parse.snippet !== lastSnippet) {
        await this.deps.appendEvent(
          contact.id,
          makeEvent('reply_received', {
            channel: 'linkedin',
            snippet: parse.snippet,
            via: 'mcp_watch',
            threadId,
            threadSnapshot: snapshot,
          }),
        );
        refreshed += 1;
        logger.info(
          { contactId: contact.id, threadId },
          'linkedin poll: new message in watched thread',
        );
        await this.deps.classifyReply(contact.id, parse.snippet);
      } else {
        await this.deps.appendEvent(
          contact.id,
          makeEvent('thread_snapshot_updated', {
            threadId,
            threadSnapshot: snapshot,
          }),
        );
        refreshed += 1;
        logger.info(
          { contactId: contact.id, threadId },
          'linkedin poll: watched thread snapshot refreshed (own side changed)',
        );
      }
    }
    return refreshed;
  }

  // ── one cycle ──

  /**
   * Single-flight wrapper: null when a cycle is already running. The timer
   * loop AND the § 8.9 dev endpoint both come through here — concurrent
   * cycles interleave their page-visit budgets and mis-report each other's
   * findings (observed live: the cycle that detected contact 124's
   * acceptance wasn't the one that answered the manual trigger).
   */
  async tryRunPollCycle(): Promise<PollCycleResult | null> {
    if (this.ticking) return null;
    this.ticking = true;
    try {
      return await this.runPollCycle();
    } finally {
      this.ticking = false;
    }
  }

  /** Run one polling cycle. Exposed for tests; production goes through
   *  `tryRunPollCycle()`. */
  async runPollCycle(): Promise<PollCycleResult> {
    const none = { acceptances: 0, replies: 0, threadIdsResolved: 0 };

    if (!(await this.isEnabled())) return { kind: 'disabled', ...none };
    if (!(await this.withinWindow())) return { kind: 'outside_window', ...none };
    const mcp = this.deps.getMcp();
    if (!mcp) return { kind: 'disabled', ...none, reason: 'mcp not configured' };

    try {
      // Pass R first: one ledger read covers the whole in-flight book and
      // retires pass A's per-profile rotation for the cycle. Pass A only
      // runs when the ledger read was unusable (fail-closed fallback).
      const recon = await this.reconciliationPass(mcp);
      let acceptances = recon.acceptances;
      if (!recon.ledgerUsed) {
        acceptances += await this.acceptancePass(mcp);
      }

      const dmSent = await this.deps.listByLinkedinStatus('DM_SENT');
      let threadIdsResolved = 0;
      let replies = 0;
      if (dmSent.length > 0) {
        const { resolved, threadIds } = await this.threadIdPass(mcp, dmSent);
        threadIdsResolved = resolved;
        if (threadIds.size > 0) {
          const selfName = await this.resolveSelfName(mcp);
          if (selfName) {
            replies = await this.replyPass(mcp, dmSent, threadIds, selfName);
          }
        }
      }

      // Pass W: watched REPLIED threads stay live (Dec 25 2026 policy).
      // resolveSelfName is a settings read once stored; null just means
      // snapshot-only refreshes this cycle.
      const watchRefreshed = await this.watchPass(
        mcp,
        await this.resolveSelfName(mcp),
      );

      // Pass D: follow-up detection (§ 8.7) — pure DB work. Failures are
      // non-fatal: log and let the next cycle retry.
      let followupsDrafted = 0;
      try {
        followupsDrafted = await this.deps.detectFollowups(this.now());
      } catch (err) {
        logger.error({ err }, 'linkedin poll: follow-up detection failed');
      }

      // Pass D2: contextual-nudge detection (Dec 25 2026) — DB + LLM, no
      // LinkedIn traffic. Same non-fatal contract; counts into the same
      // "drafted" result the UI reports.
      try {
        followupsDrafted += await this.deps.detectNudges(this.now());
      } catch (err) {
        logger.error({ err }, 'linkedin poll: nudge detection failed');
      }

      // Pass E: classification backfill (Phase 6) — DB + Gemini only.
      // Catches replies recorded before classification shipped and inline
      // calls that fell back during a Gemini outage.
      let classified = 0;
      try {
        classified = await this.deps.backfillClassifications();
      } catch (err) {
        logger.error({ err }, 'linkedin poll: classification backfill failed');
      }

      // Pass F: expiry sweep (lifecycle hygiene) — pure DB. Keeps the
      // rotation pools to live prospects; DECLINED stays resurrectable.
      let expired = 0;
      try {
        const sweep = await this.deps.sweepExpired(this.now());
        expired = sweep.connectsExpired + sweep.repliesExpired;
      } catch (err) {
        logger.error({ err }, 'linkedin poll: expiry sweep failed');
      }

      return {
        kind: 'completed',
        acceptances,
        replies,
        threadIdsResolved,
        followupsDrafted,
        classified,
        expired,
        ledgerUsed: recon.ledgerUsed,
        unverifiedFlagged: recon.unverifiedFlagged,
        skipsCorrected: recon.skipsCorrected,
        watchRefreshed,
      };
    } catch (err) {
      if (err instanceof BreakerTrippedSignal) {
        return { kind: 'breaker_tripped', ...none, reason: err.reason };
      }
      if (err instanceof LinkedInMcpUnavailableError) {
        return { kind: 'mcp_unavailable', ...none };
      }
      throw err;
    }
  }

  // ── lifecycle ──

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    logger.info('linkedin mcp poller started');
    this.scheduleNext(FIRST_TICK_DELAY_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private pollDelayMs(): number {
    return Math.floor(
      POLL_MIN_MS + this.random() * (POLL_MAX_MS - POLL_MIN_MS),
    );
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.tick();
    }, delayMs);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    let delay = RECHECK_MS;
    try {
      const result = await this.tryRunPollCycle();
      if (result === null) return; // manual cycle mid-flight; finally keeps the loop alive
      delay = result.kind === 'completed' ? this.pollDelayMs() : RECHECK_MS;
      if (result.kind === 'completed') {
        logger.info({ result }, 'linkedin poll: cycle completed');
      } else {
        logger.debug({ result }, 'linkedin poll: cycle skipped');
      }
    } catch (err) {
      logger.error({ err }, 'linkedin poll: cycle failed');
    } finally {
      this.scheduleNext(delay);
    }
  }
}

// ─── process-wide singleton ──────────────────────────────────────────────────

export const linkedinMcpPoller = new LinkedInMcpPoller();
