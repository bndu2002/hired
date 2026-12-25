/**
 * Conversation-nudge lifecycle (Dec 25 2026 — the Ganesh lane).
 *
 * A WATCHED replied thread (core/threadWatch.ts) that stalls after the
 * contact's last message gets ONE contextual, LLM-drafted nudge:
 *
 *   (none) → nudge_drafted { renderedBody, basedOnSnippet }  [the detector]
 *          → nudge_approved { approvedText }                 [the human gate]
 *          → nudge_sent { via, threadId }                    [the scheduler]
 *   any pre-sent step → queue_skipped { kind:'nudge' }       [dismissed]
 *
 * One nudge per stall: nudge events dated AFTER the latest inbound message
 * belong to the current stall; a NEW inbound message starts a fresh slate
 * (so a reply to the nudge, then another stall, can be nudged again).
 * Dismissal is terminal across stalls — "stop nudging this thread"; the
 * watch itself continues, so their eventual reply is still caught.
 *
 * The contact's status stays REPLIED throughout — like follow-ups, nudges
 * are events only.
 */

import type { EventRow, LinkedinStatus } from '@hired/types';
import { isFollowupDue } from '../core/businessDays.js';
import { makeEvent } from '../core/events.js';
import {
  computeWatchState,
  THREAD_WATCH_EVENT_TYPES,
} from '../core/threadWatch.js';
import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import * as runRepo from '../db/repositories/run.repo.js';
import * as jobRepo from '../db/repositories/job.repo.js';
import * as settingRepo from '../db/repositories/setting.repo.js';
import { logger } from '../logger.js';
import { generateNudgeOpenAI } from './openaiNudge.js';
import { SETTING_KEYS } from './settingsSeeder.js';

const DEFAULT_NUDGE_AFTER_BUSINESS_DAYS = 5;

export const NUDGE_LIFECYCLE_EVENT_TYPES = [
  'nudge_drafted',
  'nudge_approved',
  'nudge_sent',
  'queue_skipped',
] as const;

/** Everything the detector reads per contact, in one fetch. */
const DETECTOR_EVENT_TYPES = [
  ...THREAD_WATCH_EVENT_TYPES,
  ...NUDGE_LIFECYCLE_EVENT_TYPES,
  'thread_snapshot_updated',
] as const;

// ─── lifecycle reducer (pure) ────────────────────────────────────────────────

export type NudgeLifecycle =
  | { readonly state: 'none' }
  | {
      readonly state: 'drafted';
      readonly renderedBody: string;
      readonly basedOnSnippet: string;
    }
  | { readonly state: 'approved'; readonly approvedText: string }
  | { readonly state: 'sent' }
  | { readonly state: 'dismissed' };

/**
 * Reduce a contact's events to the CURRENT stall's nudge state. Only nudge
 * events after `lastInboundAt` count (a new inbound resets the slate) —
 * except dismissal, which is terminal whenever it happened.
 */
export function reduceNudgeLifecycle(
  events: readonly EventRow[],
  lastInboundAt: Date | null,
): NudgeLifecycle {
  let lifecycle: NudgeLifecycle = { state: 'none' };
  for (const e of events) {
    const isNudgeSkip =
      e.eventType === 'queue_skipped' &&
      (e.payload as { kind?: string }).kind === 'nudge';
    if (isNudgeSkip) return { state: 'dismissed' }; // terminal, any date

    if (lastInboundAt && new Date(e.createdAt) <= lastInboundAt) continue;
    switch (e.eventType) {
      case 'nudge_drafted': {
        const p = e.payload as { renderedBody?: string; basedOnSnippet?: string };
        lifecycle = {
          state: 'drafted',
          renderedBody: typeof p.renderedBody === 'string' ? p.renderedBody : '',
          basedOnSnippet:
            typeof p.basedOnSnippet === 'string' ? p.basedOnSnippet : '',
        };
        break;
      }
      case 'nudge_approved': {
        const p = e.payload as { approvedText?: string };
        lifecycle = {
          state: 'approved',
          approvedText: typeof p.approvedText === 'string' ? p.approvedText : '',
        };
        break;
      }
      case 'nudge_sent':
        lifecycle = { state: 'sent' };
        break;
      default:
        break;
    }
  }
  return lifecycle;
}

// ─── shared fetch helper ─────────────────────────────────────────────────────

async function eventsByContact(
  contactIds: readonly number[],
): Promise<Map<number, EventRow[]>> {
  const rows = await eventRepo.listByContactsAndTypes(contactIds, [
    ...DETECTOR_EVENT_TYPES,
  ]);
  const byContact = new Map<number, EventRow[]>();
  for (const row of rows) {
    const list = byContact.get(row.contactId) ?? [];
    list.push(row);
    byContact.set(row.contactId, list);
  }
  return byContact;
}

function latestInboundSnippetAndSnapshot(events: readonly EventRow[]): {
  snippet: string;
  threadText: string;
} {
  let snippet = '';
  let threadText = '';
  for (const e of events) {
    if (e.eventType === 'reply_received') {
      const p = e.payload as { snippet?: string; threadSnapshot?: string };
      if (typeof p.snippet === 'string') snippet = p.snippet;
      if (typeof p.threadSnapshot === 'string') threadText = p.threadSnapshot;
    } else if (e.eventType === 'thread_snapshot_updated') {
      const p = e.payload as { threadSnapshot?: string };
      if (typeof p.threadSnapshot === 'string') threadText = p.threadSnapshot;
    }
  }
  return { snippet, threadText };
}

// ─── the detector ────────────────────────────────────────────────────────────

/**
 * Draft contextual nudges for watched REPLIED threads whose last inbound
 * message is older than the cadence. LLM drafting is fail-closed (null →
 * skip, retry next cycle); the draft NEVER sends without the human gate.
 * Returns how many drafts were written.
 */
export async function detectAndDraftNudges(now = new Date()): Promise<number> {
  const replied = await contactRepo.listByLinkedinStatus('REPLIED');
  const candidates = replied.filter((c) => c.linkedinThreadId);
  if (candidates.length === 0) return 0;

  const cadenceRaw = await settingRepo.get(
    SETTING_KEYS.linkedinNudgeAfterBusinessDays,
  );
  const parsed = Number.parseInt(cadenceRaw?.value ?? '', 10);
  const businessDays =
    Number.isFinite(parsed) && parsed > 0
      ? parsed
      : DEFAULT_NUDGE_AFTER_BUSINESS_DAYS;

  const byContact = await eventsByContact(candidates.map((c) => c.id));
  let drafted = 0;

  for (const contact of candidates) {
    const events = byContact.get(contact.id) ?? [];
    const watch = computeWatchState(events, now);
    if (!watch.watched || !watch.lastInboundAt) continue;
    if (!isFollowupDue(watch.lastInboundAt, businessDays, now)) continue;
    if (reduceNudgeLifecycle(events, watch.lastInboundAt).state !== 'none') {
      continue; // already handled this stall, or dismissed for good
    }

    const run = await runRepo.getRunById(contact.runId);
    const job = run ? await jobRepo.getJobById(run.jobId) : null;
    if (!job) {
      logger.warn(
        { contactId: contact.id },
        'nudges: run/job not found — skipping',
      );
      continue;
    }
    const { snippet, threadText } = latestInboundSnippetAndSnapshot(events);
    if (!snippet) {
      logger.warn(
        { contactId: contact.id },
        'nudges: no inbound snippet stored — skipping',
      );
      continue;
    }

    const draft = await generateNudgeOpenAI({
      contactName: contact.name,
      jobTitle: job.jobTitle,
      companyName: job.companyName,
      lastInboundSnippet: snippet,
      threadText,
    });
    if (draft === null) continue; // fail-closed; next cycle retries

    await eventRepo.append(
      contact.id,
      makeEvent('nudge_drafted', {
        renderedBody: draft,
        basedOnSnippet: snippet,
      }),
    );
    drafted += 1;
    logger.info(
      { contactId: contact.id, businessDays },
      'nudges: contextual nudge drafted, awaiting approval',
    );
  }
  return drafted;
}

// ─── the human gate (approve / dismiss) ──────────────────────────────────────

export type NudgeActionResult =
  | { status: 'ok'; contactId: number }
  | { status: 'contact_not_found'; contactId: number }
  | {
      status: 'illegal_state';
      contactId: number;
      lifecycle: NudgeLifecycle['state'];
      linkedinStatus: LinkedinStatus;
    };

async function currentLifecycle(contactId: number): Promise<NudgeLifecycle> {
  const events = (await eventsByContact([contactId])).get(contactId) ?? [];
  const watch = computeWatchState(events, new Date());
  return reduceNudgeLifecycle(events, watch.lastInboundAt);
}

/** Approve a drafted nudge with the exact text to send. */
export async function approveNudge(input: {
  contactId: number;
  text: string;
}): Promise<NudgeActionResult> {
  const contact = await contactRepo.getById(input.contactId);
  if (!contact) return { status: 'contact_not_found', contactId: input.contactId };
  const lifecycle = await currentLifecycle(contact.id);
  if (contact.linkedinStatus !== 'REPLIED' || lifecycle.state !== 'drafted') {
    return {
      status: 'illegal_state',
      contactId: contact.id,
      lifecycle: lifecycle.state,
      linkedinStatus: contact.linkedinStatus,
    };
  }
  await eventRepo.append(
    contact.id,
    makeEvent('nudge_approved', { approvedText: input.text }),
  );
  logger.info({ contactId: contact.id }, 'nudges: nudge approved');
  return { status: 'ok', contactId: contact.id };
}

/** Dismiss — "stop nudging this thread" (terminal; watching continues). */
export async function dismissNudge(input: {
  contactId: number;
}): Promise<NudgeActionResult> {
  const contact = await contactRepo.getById(input.contactId);
  if (!contact) return { status: 'contact_not_found', contactId: input.contactId };
  const lifecycle = await currentLifecycle(contact.id);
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
    makeEvent('queue_skipped', { kind: 'nudge', reason: 'dismissed by user' }),
  );
  logger.info({ contactId: contact.id }, 'nudges: nudge dismissed');
  return { status: 'ok', contactId: contact.id };
}

// ─── Approvals-view reads ────────────────────────────────────────────────────

export interface NudgeQueueItem {
  readonly contactId: number;
  readonly name: string;
  readonly title: string | null;
  readonly linkedinUrl: string;
  readonly runId: number;
  readonly companyName: string;
  readonly jobTitle: string;
  readonly draft: string;
  /** Their last message — shown above the draft on the card. */
  readonly basedOnSnippet: string;
}

/** Nudges for the Approvals view, split by lifecycle like follow-ups. */
export async function listNudgeQueue(): Promise<{
  drafts: NudgeQueueItem[];
  approved: NudgeQueueItem[];
}> {
  const rows = await contactRepo.listWithJobByLinkedinStatus('REPLIED');
  if (rows.length === 0) return { drafts: [], approved: [] };
  const byContact = await eventsByContact(rows.map((r) => r.id));

  const drafts: NudgeQueueItem[] = [];
  const approved: NudgeQueueItem[] = [];
  for (const r of rows) {
    if (!r.linkedinUrl) continue;
    const events = byContact.get(r.id) ?? [];
    const watch = computeWatchState(events, new Date());
    const lifecycle = reduceNudgeLifecycle(events, watch.lastInboundAt);
    const { snippet } = latestInboundSnippetAndSnapshot(events);
    const base = {
      contactId: r.id,
      name: r.name,
      title: r.title,
      linkedinUrl: r.linkedinUrl,
      runId: r.runId,
      companyName: r.job.companyName,
      jobTitle: r.job.jobTitle,
      basedOnSnippet: snippet,
    };
    if (lifecycle.state === 'drafted') {
      drafts.push({
        ...base,
        draft: lifecycle.renderedBody,
        basedOnSnippet: lifecycle.basedOnSnippet || snippet,
      });
    } else if (lifecycle.state === 'approved') {
      approved.push({ ...base, draft: lifecycle.approvedText });
    }
  }
  return { drafts, approved };
}
