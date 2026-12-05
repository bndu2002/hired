/**
 * Connect automation action provider (D11, tasks.md § 8.4).
 *
 * Registered with the LinkedInAutomationScheduler as the highest-priority
 * provider. Picks up contacts in `CONNECT_DRAFTED` — reaching that status
 * requires the user's Run-modal Send, which per D11 is the bulk approval for
 * bare connects — and sends the connection request through the MCP server.
 *
 * D11 invariants enforced here:
 *   - Flow B: connects are BARE. `connect_with_person` is called without a
 *     note, structurally — the deps signature doesn't even accept one.
 *   - Audit: every event this provider writes carries `via: 'linkedin_mcp'`
 *     plus the raw MCP status, so the append-only log explains itself.
 *   - Idempotent re-runs: execute() re-reads the contact first and no-ops
 *     when it already advanced past CONNECT_DRAFTED (acceptance email raced
 *     us, user marked it manually, a previous tick half-completed).
 *
 * Result → event mapping (tasks.md § 8.4):
 *   connected            → linkedin_connect_sent            → CONNECT_SENT
 *   pending              → linkedin_connect_sent (an invite IS outstanding —
 *                          record it so we start watching for acceptance)
 *   already_connected /  → linkedin_connect_sent + linkedin_acceptance_
 *   accepted               detected, so the log reads drafted → sent →
 *                          accepted → CONNECTED; the DM auto-draft
 *                          reconciler is then kicked to render the DM draft
 *   follow_only / connect_unavailable / unavailable / …
 *                        → queue_skipped {kind:'connect', reason} → SKIPPED
 *   retriable / checkpoint / outcome_unknown
 *                        → NO events, status unchanged; the scheduler owns
 *                          the response (jittered retry vs circuit breaker).
 *                          A post-resume retry is tolerable because the MCP
 *                          tool re-reads the profile's live state first and
 *                          reports 'pending'/'already_connected' instead of
 *                          double-sending when the earlier attempt landed.
 */

import type { AppEvent, LinkedinStatus } from '@hired/types';
import { makeEvent } from '../core/events.js';
import { extractLinkedInSlug } from '../core/linkedinNotificationParser.js';
import {
  canApplyLinkedinEvent,
  nextLinkedinStatus,
} from '../core/stateMachines.js';
import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import { logger } from '../logger.js';
import { reconcileMissingDmDrafts } from './dmDraftReconciler.js';
import type {
  ActionProvider,
  AutomationAction,
} from './linkedinAutomation.js';
import {
  classifyConnectResult,
  getLinkedInMcp,
  type ClassifiedOutcome,
  type ConnectResult,
} from './linkedinMcp.js';

// ─── injectable dependencies (narrow, for tests) ────────────────────────────

/** The slice of a contact row this provider needs. */
export interface ConnectCandidate {
  readonly id: number;
  readonly linkedinUrl: string | null;
  readonly linkedinStatus: LinkedinStatus;
}

export interface ConnectProviderDeps {
  /**
   * Contacts currently in CONNECT_DRAFTED, in the order automation should
   * take them (oldest first — they age in the pipeline).
   */
  readonly listConnectDrafted: () => Promise<readonly ConnectCandidate[]>;
  readonly getContact: (id: number) => Promise<ConnectCandidate | null>;
  readonly appendEvent: (contactId: number, event: AppEvent) => Promise<unknown>;
  readonly updateLinkedinStatus: (
    contactId: number,
    status: LinkedinStatus,
  ) => Promise<void>;
  /** Bare connect (Flow B) — no note parameter on purpose. */
  readonly connectWithPerson: (linkedinUsername: string) => Promise<ConnectResult>;
  /** Kick the DM auto-draft path after a synthesized acceptance. */
  readonly reconcileDmDrafts: () => Promise<unknown>;
}

function defaultDeps(): ConnectProviderDeps {
  return {
    listConnectDrafted: async () => {
      const rows = await contactRepo.listWithJobByLinkedinStatus('CONNECT_DRAFTED');
      // The repo orders newest-first for the Queue UI; automation drains
      // oldest-first so early selections aren't starved by new runs.
      return rows
        .map((r) => ({
          id: r.id,
          linkedinUrl: r.linkedinUrl,
          linkedinStatus: r.linkedinStatus,
        }))
        .reverse();
    },
    getContact: async (id) => {
      const c = await contactRepo.getById(id);
      return c
        ? { id: c.id, linkedinUrl: c.linkedinUrl, linkedinStatus: c.linkedinStatus }
        : null;
    },
    appendEvent: (contactId, event) => eventRepo.append(contactId, event),
    updateLinkedinStatus: contactRepo.updateLinkedinStatus,
    connectWithPerson: (linkedinUsername) => {
      const mcp = getLinkedInMcp();
      if (!mcp) {
        // index.ts only registers this provider when LINKEDIN_MCP_DIR is set,
        // so a null singleton here is a wiring bug, not a runtime condition.
        throw new Error(
          'connect automation: LINKEDIN_MCP_DIR not configured but provider registered',
        );
      }
      return mcp.connectWithPerson(linkedinUsername); // bare — Flow B
    },
    reconcileDmDrafts: reconcileMissingDmDrafts,
  };
}

// ─── event application helpers ───────────────────────────────────────────────

/**
 * Append an event + flip the derived status cache, mirroring the queue
 * service's semantics: no-op (no duplicate event) when already at the target
 * status, and a logged no-op (never a throw) when the contact advanced past
 * the point where this event is legal — the world moving on mid-action is
 * an expected race, not a programmer error. Returns the resulting status.
 */
async function applyEvent(
  deps: ConnectProviderDeps,
  contactId: number,
  current: LinkedinStatus,
  event: AppEvent,
): Promise<LinkedinStatus> {
  if (!canApplyLinkedinEvent(current, event)) {
    logger.info(
      { contactId, current, eventType: event.type },
      'connect automation: event no longer applicable — skipping append',
    );
    return current;
  }
  const next = nextLinkedinStatus(current, event);
  if (next !== current) {
    await deps.appendEvent(contactId, event);
    await deps.updateLinkedinStatus(contactId, next);
  }
  return next;
}

/** Mark a contact SKIPPED with an audit reason. Tolerates races (re-reads). */
async function applySkip(
  deps: ConnectProviderDeps,
  contactId: number,
  reason: string,
): Promise<void> {
  const contact = await deps.getContact(contactId);
  if (!contact) return;
  const event = makeEvent('queue_skipped', {
    kind: 'connect',
    reason,
    via: 'linkedin_mcp',
  });
  if (!canApplyLinkedinEvent(contact.linkedinStatus, event)) {
    // Advanced past CONNECT_DRAFTED while we were deciding — nothing to skip.
    logger.info(
      { contactId, currentStatus: contact.linkedinStatus, reason },
      'connect automation: skip not applicable anymore',
    );
    return;
  }
  const next = await applyEvent(deps, contactId, contact.linkedinStatus, event);
  logger.info(
    { contactId, reason, to: next },
    'connect automation: contact skipped',
  );
}

// ─── the action ──────────────────────────────────────────────────────────────

function makeConnectAction(
  deps: ConnectProviderDeps,
  contactId: number,
  linkedinUsername: string,
): AutomationAction {
  return {
    kind: 'connect',
    contactId,
    async execute(): Promise<ClassifiedOutcome> {
      // Re-read right before acting: the contact may have advanced since
      // nextDue() (acceptance email landed, user acted manually). Makes a
      // re-run of the same action a no-op instead of a double send.
      const contact = await deps.getContact(contactId);
      if (!contact || contact.linkedinStatus !== 'CONNECT_DRAFTED') {
        return {
          outcome: 'already_done',
          reason: `contact no longer CONNECT_DRAFTED (now: ${contact?.linkedinStatus ?? 'missing'})`,
        };
      }

      const result = await deps.connectWithPerson(linkedinUsername);
      const classified = classifyConnectResult(result);

      // The MCP call takes tens of seconds — long enough for another writer
      // (a racing tick before the single-flight guard existed, the Gmail
      // poller, a manual dashboard action) to have advanced this contact.
      // Events are applied against a FRESH read, never the pre-call one,
      // so a stale snapshot can't append duplicate rows (8.9 drill finding:
      // events 369/370 on contact 124).
      const fresh = await deps.getContact(contactId);
      const currentStatus = fresh?.linkedinStatus ?? contact.linkedinStatus;

      switch (classified.outcome) {
        case 'ok':
        case 'already_done': {
          // 'connected' (we sent it) and 'pending' (an invite was already
          // outstanding) both mean: an invitation exists — record the send
          // and start watching for acceptance.
          const sentEvent = makeEvent('linkedin_connect_sent', {
            via: 'linkedin_mcp',
            mcpStatus: result.status,
          });
          let status = await applyEvent(
            deps,
            contactId,
            currentStatus,
            sentEvent,
          );

          // 1st-degree already (or our visit accepted THEIR invite): the
          // connection phase is over — synthesize the acceptance so the log
          // reads drafted → sent → accepted and the DM pipeline takes over.
          if (result.status === 'already_connected' || result.status === 'accepted') {
            const acceptanceEvent = makeEvent('linkedin_acceptance_detected', {
              via: 'linkedin_mcp',
              mcpStatus: result.status,
            });
            status = await applyEvent(deps, contactId, status, acceptanceEvent);
            // Render the DM draft now rather than waiting for the next
            // reconciler pass. Non-fatal: the reconciler is the safety net.
            await deps.reconcileDmDrafts().catch((err: unknown) => {
              logger.warn(
                { err, contactId },
                'connect automation: post-acceptance DM-draft reconcile failed',
              );
            });
          }

          logger.info(
            { contactId, mcpStatus: result.status, to: status },
            'connect automation: connect recorded',
          );
          return classified;
        }

        case 'skipped_permanent': {
          await applySkip(deps, contactId, classified.reason);
          return classified;
        }

        default:
          // retriable / checkpoint / outcome_unknown: leave the contact in
          // CONNECT_DRAFTED and write nothing — the scheduler decides what
          // happens next (jittered retry vs tripping the breaker).
          return classified;
      }
    },
  };
}

// ─── the provider ────────────────────────────────────────────────────────────

/**
 * Build the connect ActionProvider. `index.ts` registers it (first — highest
 * priority) when `LINKEDIN_MCP_DIR` is configured. Tests inject fake deps.
 */
export function createConnectActionProvider(
  overrides?: Partial<ConnectProviderDeps>,
): ActionProvider {
  const deps: ConnectProviderDeps = { ...defaultDeps(), ...overrides };

  return {
    kind: 'connect',
    async nextDue(): Promise<AutomationAction | null> {
      const candidates = await deps.listConnectDrafted();
      for (const candidate of candidates) {
        const username = candidate.linkedinUrl
          ? extractLinkedInSlug(candidate.linkedinUrl)
          : null;
        if (!username) {
          // Can never be automated — there's no username to hand the MCP
          // tool. Skip it here (not in execute) so one broken row doesn't
          // burn a jittered action slot on every tick.
          await applySkip(
            deps,
            candidate.id,
            `no usable LinkedIn username in stored url: ${candidate.linkedinUrl ?? '(none)'}`,
          );
          continue;
        }
        return makeConnectAction(deps, candidate.id, username);
      }
      return null;
    },
  };
}
