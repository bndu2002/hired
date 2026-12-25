/**
 * Follow-up lifecycle (D11, tasks.md § 8.7).
 *
 * Follow-ups are tracked as EVENTS ONLY — the contact's status stays
 * DM_SENT throughout (design.md § 6). The lifecycle per contact:
 *
 *   (none) → followup_drafted { renderedBody, dueAt, round } [the detector]
 *          → followup_approved { approvedText }              [the human gate]
 *          → followup_sent { via, round }                    [the scheduler]
 *   any pre-sent step → queue_skipped { kind:'followup' }    [dismissed]
 *
 * MAX TWO ROUNDS per contact (Dec 25 2026 — her locked policy): round 1
 * after `linkedin.followup_after_business_days` (3) business days from the
 * DM, round 2 after `linkedin.followup2_after_business_days` (5) business
 * days from round 1's send, each with its OWN template (repeating the same
 * "any update?" text reads as a bot; round 2 is the softer closer). After
 * round 2 the lifecycle is exhausted; the 14-day expiry sweep closes the
 * contact out. A dismissal at ANY point means "stop following up with this
 * person" — terminal across rounds, not a skip of one round. A reply ends
 * everything: the contact leaves DM_SENT and falls out of every query here.
 *
 * The detector runs inside the MCP poller's cycle (pure DB work; no MCP
 * calls).
 */

import type { EventRow, LinkedinStatus } from '@hired/types';
import { isFollowupDue } from '../core/businessDays.js';
import { makeEvent } from '../core/events.js';
import { normalizeJobLink } from '../core/jobLink.js';
import { render, UnresolvedTemplateVarsError } from '../core/templating.js';
import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import * as jobRepo from '../db/repositories/job.repo.js';
import * as runRepo from '../db/repositories/run.repo.js';
import * as settingRepo from '../db/repositories/setting.repo.js';
import { logger } from '../logger.js';
import { SETTING_KEYS } from './settingsSeeder.js';

const DEFAULT_FOLLOWUP_AFTER_BUSINESS_DAYS = 3;
const DEFAULT_FOLLOWUP2_AFTER_BUSINESS_DAYS = 5;
/** Hard ceiling on touches after the DM. Two is persistence; three is
 *  pestering — and other contacts of hers work at the same company. */
export const MAX_FOLLOWUP_ROUNDS = 2;

/** Every event type the lifecycle reducer needs to see. */
export const FOLLOWUP_LIFECYCLE_EVENT_TYPES = [
  'linkedin_dm_sent',
  'followup_drafted',
  'followup_approved',
  'followup_sent',
  'queue_skipped',
] as const;

// ─── lifecycle reducer (pure) ────────────────────────────────────────────────

export type FollowupLifecycle =
  | {
      readonly state: 'none';
      readonly lastDmSentAt: Date | null;
      /** Rounds already sent (0 or 1 here; 2 becomes 'exhausted'). */
      readonly roundsSent: number;
      /** When the latest follow-up went out — round 2's cadence anchor. */
      readonly lastFollowupSentAt: Date | null;
    }
  | {
      readonly state: 'drafted';
      readonly renderedBody: string;
      readonly dueAt: string;
      /** Which touch this draft is (1-based). */
      readonly round: number;
    }
  | {
      readonly state: 'approved';
      readonly approvedText: string;
      readonly round: number;
    }
  | { readonly state: 'exhausted' }
  | { readonly state: 'dismissed' };

/**
 * Reduce one contact's (chronological) events to their follow-up lifecycle
 * state. Dismissal is terminal across rounds; a send returns the lifecycle
 * to 'none' with the round counted, until MAX_FOLLOWUP_ROUNDS makes it
 * 'exhausted'.
 */
export function reduceFollowupLifecycle(
  events: readonly EventRow[],
): FollowupLifecycle {
  let lifecycle: FollowupLifecycle = {
    state: 'none',
    lastDmSentAt: null,
    roundsSent: 0,
    lastFollowupSentAt: null,
  };
  let roundsSent = 0;
  for (const e of events) {
    if (lifecycle.state === 'exhausted' || lifecycle.state === 'dismissed') {
      break;
    }
    switch (e.eventType) {
      case 'linkedin_dm_sent':
        if (lifecycle.state === 'none') {
          lifecycle = { ...lifecycle, lastDmSentAt: new Date(e.createdAt) };
        }
        break;
      case 'followup_drafted': {
        const p = e.payload as {
          renderedBody?: string;
          dueAt?: string;
          round?: number;
        };
        lifecycle = {
          state: 'drafted',
          renderedBody: typeof p.renderedBody === 'string' ? p.renderedBody : '',
          dueAt: typeof p.dueAt === 'string' ? p.dueAt : e.createdAt,
          round: typeof p.round === 'number' ? p.round : roundsSent + 1,
        };
        break;
      }
      case 'followup_approved': {
        const p = e.payload as { approvedText?: string };
        lifecycle = {
          state: 'approved',
          approvedText: typeof p.approvedText === 'string' ? p.approvedText : '',
          round:
            lifecycle.state === 'drafted' ? lifecycle.round : roundsSent + 1,
        };
        break;
      }
      case 'followup_sent':
        roundsSent += 1;
        lifecycle =
          roundsSent >= MAX_FOLLOWUP_ROUNDS
            ? { state: 'exhausted' }
            : {
                state: 'none',
                lastDmSentAt: null,
                roundsSent,
                lastFollowupSentAt: new Date(e.createdAt),
              };
        break;
      case 'queue_skipped':
        if ((e.payload as { kind?: string }).kind === 'followup') {
          lifecycle = { state: 'dismissed' };
        }
        break;
      default:
        break;
    }
  }
  return lifecycle;
}

/** Fetch + reduce lifecycles for a set of contacts in one query. */
export async function lifecyclesFor(
  contactIds: readonly number[],
): Promise<Map<number, FollowupLifecycle>> {
  const rows = await eventRepo.listByContactsAndTypes(
    contactIds,
    FOLLOWUP_LIFECYCLE_EVENT_TYPES,
  );
  const byContact = new Map<number, EventRow[]>();
  for (const row of rows) {
    const list = byContact.get(row.contactId) ?? [];
    list.push(row);
    byContact.set(row.contactId, list);
  }
  const out = new Map<number, FollowupLifecycle>();
  for (const id of contactIds) {
    out.set(id, reduceFollowupLifecycle(byContact.get(id) ?? []));
  }
  return out;
}

// ─── the detector ────────────────────────────────────────────────────────────

async function cadenceSetting(key: string, fallback: number): Promise<number> {
  const raw = await settingRepo.get(key);
  const parsed = Number.parseInt(raw?.value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Draft follow-ups for every DM_SENT contact whose round's cadence has
 * elapsed. Pure DB work — safe to run from the poller cycle. Returns how
 * many drafts were written.
 *
 * Round 1 anchors on the DM send; round 2 anchors on round 1's send and
 * uses its own (softer) template. 'exhausted'/'dismissed' lifecycles are
 * never drafted again.
 *
 * Render failures (missing template/run/job, unresolved vars) are logged
 * and skipped — the next cycle retries, nothing is ever guessed.
 */
export async function detectAndDraftFollowups(now = new Date()): Promise<number> {
  const contacts = await contactRepo.listByLinkedinStatus('DM_SENT');
  if (contacts.length === 0) return 0;

  const [round1Days, round2Days] = await Promise.all([
    cadenceSetting(
      SETTING_KEYS.linkedinFollowupAfterBusinessDays,
      DEFAULT_FOLLOWUP_AFTER_BUSINESS_DAYS,
    ),
    cadenceSetting(
      SETTING_KEYS.linkedinFollowup2AfterBusinessDays,
      DEFAULT_FOLLOWUP2_AFTER_BUSINESS_DAYS,
    ),
  ]);

  const lifecycles = await lifecyclesFor(contacts.map((c) => c.id));
  let drafted = 0;

  for (const contact of contacts) {
    const lifecycle = lifecycles.get(contact.id);
    if (!lifecycle || lifecycle.state !== 'none') continue;

    const round = lifecycle.roundsSent + 1;
    const anchor =
      round === 1 ? lifecycle.lastDmSentAt : lifecycle.lastFollowupSentAt;
    if (!anchor) {
      // Round 1 with no linkedin_dm_sent event — status cache drift; loud.
      // (Round 2's anchor is set by the reducer itself, so it never lands
      // here.)
      logger.warn(
        { contactId: contact.id, round },
        'followups: contact has no cadence anchor event — skipping',
      );
      continue;
    }
    const businessDays = round === 1 ? round1Days : round2Days;
    if (!isFollowupDue(anchor, businessDays, now)) continue;

    const body = await renderFollowupBody(
      contact.id,
      contact.runId,
      contact.name,
      round,
    );
    if (body === null) continue;

    await eventRepo.append(
      contact.id,
      makeEvent('followup_drafted', {
        renderedBody: body,
        dueAt: now.toISOString(),
        round,
      }),
    );
    drafted += 1;
    logger.info(
      { contactId: contact.id, round, businessDays },
      'followups: follow-up drafted, awaiting approval',
    );
  }
  return drafted;
}

async function renderFollowupBody(
  contactId: number,
  runId: number,
  contactName: string,
  round: number,
): Promise<string | null> {
  const templateKey =
    round === 1
      ? SETTING_KEYS.linkedinFollowupTemplate
      : SETTING_KEYS.linkedinFollowupTemplate2;
  const template = await settingRepo.get(templateKey);
  if (!template || !template.value.trim()) {
    logger.warn(
      { contactId, key: templateKey },
      'followups: template setting missing or empty — skipping',
    );
    return null;
  }
  const run = await runRepo.getRunById(runId);
  if (!run) {
    logger.warn({ contactId, runId }, 'followups: run not found — skipping');
    return null;
  }
  const job = await jobRepo.getJobById(run.jobId);
  if (!job) {
    logger.warn(
      { contactId, jobId: run.jobId },
      'followups: job not found — skipping',
    );
    return null;
  }

  // Same variable set as the DM renderer (full name, never split — see
  // dmDraftRenderer.ts for why). The follow-up template only uses
  // outreachEmployeeName + jobTitle, but unused vars are harmless.
  try {
    return render(template.value, {
      outreachEmployeeName: contactName,
      jobTitle: job.jobTitle,
      companyName: job.companyName,
      jobLink: normalizeJobLink(job.jobUrl),
    });
  } catch (err) {
    if (err instanceof UnresolvedTemplateVarsError) {
      logger.warn(
        { contactId, missing: err.missing },
        'followups: template references unknown variables — skipping',
      );
      return null;
    }
    throw err;
  }
}

// ─── the human gate (approve / dismiss) ──────────────────────────────────────

export type FollowupActionResult =
  | { status: 'ok'; contactId: number }
  | { status: 'contact_not_found'; contactId: number }
  | {
      status: 'illegal_state';
      contactId: number;
      lifecycle: FollowupLifecycle['state'];
      linkedinStatus: LinkedinStatus;
    };

/**
 * Approve a drafted follow-up with the exact text to send (the user may
 * have edited). Legal only while the lifecycle is 'drafted' (re-approving
 * an approved one is illegal_state: to change the text, dismiss is not
 * available post-approval in v1 — cancel via dismiss, wait for nothing;
 * in practice the UI hides approve once approved).
 */
export async function approveFollowup(input: {
  contactId: number;
  text: string;
}): Promise<FollowupActionResult> {
  const contact = await contactRepo.getById(input.contactId);
  if (!contact) {
    return { status: 'contact_not_found', contactId: input.contactId };
  }
  const lifecycle =
    (await lifecyclesFor([contact.id])).get(contact.id) ??
    ({ state: 'none', lastDmSentAt: null } as const);

  if (contact.linkedinStatus !== 'DM_SENT' || lifecycle.state !== 'drafted') {
    return {
      status: 'illegal_state',
      contactId: contact.id,
      lifecycle: lifecycle.state,
      linkedinStatus: contact.linkedinStatus,
    };
  }

  await eventRepo.append(
    contact.id,
    makeEvent('followup_approved', { approvedText: input.text }),
  );
  logger.info({ contactId: contact.id }, 'followups: follow-up approved');
  return { status: 'ok', contactId: contact.id };
}

/**
 * Dismiss a drafted or approved follow-up — "don't follow up with this
 * person". The contact's status is untouched; only the follow-up lifecycle
 * ends (terminal: the detector never drafts another).
 */
export async function dismissFollowup(input: {
  contactId: number;
}): Promise<FollowupActionResult> {
  const contact = await contactRepo.getById(input.contactId);
  if (!contact) {
    return { status: 'contact_not_found', contactId: input.contactId };
  }
  const lifecycle =
    (await lifecyclesFor([contact.id])).get(contact.id) ??
    ({ state: 'none', lastDmSentAt: null } as const);

  if (lifecycle.state !== 'drafted' && lifecycle.state !== 'approved') {
    return {
      status: 'illegal_state',
      contactId: contact.id,
      lifecycle: lifecycle.state,
      linkedinStatus: contact.linkedinStatus,
    };
  }

  await eventRepo.append(
    contact.id,
    makeEvent('queue_skipped', {
      kind: 'followup',
      reason: 'dismissed by user',
    }),
  );
  logger.info({ contactId: contact.id }, 'followups: follow-up dismissed');
  return { status: 'ok', contactId: contact.id };
}

// ─── Approvals-view reads ────────────────────────────────────────────────────

export interface FollowupQueueItem {
  readonly contactId: number;
  readonly name: string;
  readonly title: string | null;
  readonly linkedinUrl: string;
  readonly runId: number;
  readonly companyName: string;
  readonly jobTitle: string;
  readonly draft: string;
  readonly dueAt: string | null;
  /** Which touch this is — "Follow-up 1 of 2" on the card. */
  readonly round: number;
  readonly maxRounds: number;
}

/**
 * Follow-ups for the Approvals view, split by lifecycle:
 *   drafts   — awaiting the human gate (editable in the UI)
 *   approved — waiting for the scheduler to send (cancellable)
 */
export async function listFollowupQueue(): Promise<{
  drafts: FollowupQueueItem[];
  approved: FollowupQueueItem[];
}> {
  const rows = await contactRepo.listWithJobByLinkedinStatus('DM_SENT');
  if (rows.length === 0) return { drafts: [], approved: [] };
  const lifecycles = await lifecyclesFor(rows.map((r) => r.id));

  const drafts: FollowupQueueItem[] = [];
  const approved: FollowupQueueItem[] = [];
  for (const r of rows) {
    const lifecycle = lifecycles.get(r.id);
    if (!lifecycle || !r.linkedinUrl) continue;
    const base = {
      contactId: r.id,
      name: r.name,
      title: r.title,
      linkedinUrl: r.linkedinUrl,
      runId: r.runId,
      companyName: r.job.companyName,
      jobTitle: r.job.jobTitle,
    };
    if (lifecycle.state === 'drafted') {
      drafts.push({
        ...base,
        draft: lifecycle.renderedBody,
        dueAt: lifecycle.dueAt,
        round: lifecycle.round,
        maxRounds: MAX_FOLLOWUP_ROUNDS,
      });
    } else if (lifecycle.state === 'approved') {
      approved.push({
        ...base,
        draft: lifecycle.approvedText,
        dueAt: null,
        round: lifecycle.round,
        maxRounds: MAX_FOLLOWUP_ROUNDS,
      });
    }
  }
  return { drafts, approved };
}
