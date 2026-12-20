/**
 * LinkedIn Queue service — the backend of Phase 5's Queue UI.
 *
 * Two reads + one mutation:
 *
 *   listConnect() → every contact in CONNECT_DRAFTED, with their job
 *       context. Vandana opens the Connect tab, clicks a contact's
 *       "Open on LinkedIn", sends the connect request manually on
 *       LinkedIn itself (D1), then hits "Mark sent" in the UI.
 *
 *   listDm()      → every contact in DM_DRAFTED, with their job context
 *       AND the auto-rendered DM body (from the inbound poller's
 *       auto-draft step). Same manual-send-then-mark-sent flow.
 *
 *   markSent({ contactId, kind: 'connect' | 'dm' }) → appends the
 *       corresponding `linkedin_connect_sent` / `linkedin_dm_sent` event
 *       and advances the state machine. Idempotent — a double-click
 *       returns `already_sent` instead of appending twice (same rule
 *       the inbound poller uses).
 *
 * Nothing in this file touches LinkedIn directly. Every state transition
 * is driven by a human action in the Queue UI (D1 — no scripted
 * LinkedIn). The service is just a thin wrapper around repos + the state
 * machine so routes can stay thin and testable.
 */

import type { LinkedinStatus } from '@hired/types';
import { makeEvent } from '../core/events.js';
import {
  canApplyLinkedinEvent,
  nextLinkedinStatus,
} from '../core/stateMachines.js';
import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import { logger } from '../logger.js';

// ─── read types ─────────────────────────────────────────────────────────────

/** One row in the Connect tab. All fields that render in the Queue card. */
export interface QueueConnectItem {
  readonly contactId: number;
  readonly name: string;
  readonly title: string | null;
  readonly linkedinUrl: string;
  readonly runId: number;
  readonly companyName: string;
  readonly jobTitle: string;
  /** Failed automation attempts at THIS stage in the last 48h (Dec 19
   *  2026 failure-visibility). ≥2 renders a loud "stuck" badge so a
   *  broken send never passes for a slow one. */
  readonly stuckCount?: number | undefined;
  readonly lastFailureReason?: string | undefined;
  readonly lastFailureAt?: string | undefined;
}

const STUCK_WINDOW_MS = 48 * 60 * 60 * 1000;

/** Recent linkedin_action_failed aggregates per contact, for one stage. */
async function failureInfoByContact(
  contactIds: readonly number[],
  kind: 'connect' | 'dm' | 'followup',
): Promise<
  Map<number, { stuckCount: number; lastFailureReason: string; lastFailureAt: string }>
> {
  const out = new Map<
    number,
    { stuckCount: number; lastFailureReason: string; lastFailureAt: string }
  >();
  if (contactIds.length === 0) return out;
  const events = await eventRepo.listByContactsAndTypes(contactIds, [
    'linkedin_action_failed',
  ]);
  const cutoff = Date.now() - STUCK_WINDOW_MS;
  for (const e of events) {
    const p = e.payload as { kind?: string; reason?: string };
    if (p.kind !== kind) continue;
    if (new Date(e.createdAt).getTime() < cutoff) continue;
    const prev = out.get(e.contactId);
    out.set(e.contactId, {
      stuckCount: (prev?.stuckCount ?? 0) + 1,
      lastFailureReason: p.reason ?? 'unknown failure',
      lastFailureAt: new Date(e.createdAt).toISOString(),
    });
  }
  return out;
}

/** One row in the DM tab. Same as connect, plus the auto-drafted body. */
export interface QueueDmItem extends QueueConnectItem {
  readonly draft: string;
  /** Employer verification verdict recorded at draft time (Dec 19 2026).
   *  Absent on drafts older than the feature. */
  readonly employerCheck?: 'verified' | 'unverifiable' | 'override' | undefined;
  readonly profileCompany?: string | undefined;
}

/** Latest linkedin_dm_drafted payload per contact → employer-check fields. */
async function employerCheckByContact(
  contactIds: readonly number[],
): Promise<Map<number, { employerCheck?: QueueDmItem['employerCheck']; profileCompany?: string }>> {
  const out = new Map<
    number,
    { employerCheck?: QueueDmItem['employerCheck']; profileCompany?: string }
  >();
  if (contactIds.length === 0) return out;
  const events = await eventRepo.listByContactsAndTypes(contactIds, [
    'linkedin_dm_drafted',
  ]);
  for (const e of events) {
    // ascending order — later rows overwrite, so the latest draft wins
    const p = e.payload as {
      employerCheck?: QueueDmItem['employerCheck'];
      profileCompany?: string;
    };
    out.set(e.contactId, {
      ...(p.employerCheck !== undefined ? { employerCheck: p.employerCheck } : {}),
      ...(p.profileCompany !== undefined ? { profileCompany: p.profileCompany } : {}),
    });
  }
  return out;
}

// ─── reads ──────────────────────────────────────────────────────────────────

/**
 * List everything the user should Connect to right now. Filters out any
 * CONNECT_DRAFTED row that somehow lost its linkedin_url (shouldn't
 * happen — the send phase skips contacts without one — but a corrupted
 * row shouldn't crash the Queue).
 */
export async function listConnect(): Promise<QueueConnectItem[]> {
  const rows = await contactRepo.listWithJobByLinkedinStatus('CONNECT_DRAFTED');
  const failures = await failureInfoByContact(
    rows.map((r) => r.id),
    'connect',
  );
  const items: QueueConnectItem[] = [];
  for (const r of rows) {
    if (!r.linkedinUrl) {
      logger.warn(
        { contactId: r.id, status: r.linkedinStatus },
        'queue: contact in CONNECT_DRAFTED without linkedin_url — skipping',
      );
      continue;
    }
    items.push({
      contactId: r.id,
      name: r.name,
      title: r.title,
      linkedinUrl: r.linkedinUrl,
      runId: r.runId,
      companyName: r.job.companyName,
      jobTitle: r.job.jobTitle,
      ...(failures.get(r.id) ?? {}),
    });
  }
  return items;
}

/**
 * List everything the user should DM right now. A DM_DRAFTED contact
 * without a stored draft is a bug (the poller writes both or neither);
 * we skip + log loudly rather than render an empty-draft card.
 */
export async function listDm(): Promise<QueueDmItem[]> {
  const rows = await contactRepo.listWithJobByLinkedinStatus('DM_DRAFTED');
  const checks = await employerCheckByContact(rows.map((r) => r.id));
  const items: QueueDmItem[] = [];
  for (const r of rows) {
    if (!r.linkedinUrl) {
      logger.warn(
        { contactId: r.id },
        'queue: contact in DM_DRAFTED without linkedin_url — skipping',
      );
      continue;
    }
    if (!r.linkedinDmDraft) {
      logger.error(
        { contactId: r.id },
        'queue: contact in DM_DRAFTED without a stored draft — poller invariant violated',
      );
      continue;
    }
    items.push({
      contactId: r.id,
      name: r.name,
      title: r.title,
      linkedinUrl: r.linkedinUrl,
      runId: r.runId,
      companyName: r.job.companyName,
      jobTitle: r.job.jobTitle,
      draft: r.linkedinDmDraft,
      ...(checks.get(r.id) ?? {}),
    });
  }
  return items;
}

/**
 * Approved DMs waiting for the automation scheduler to send (D11, § 8.6).
 * The Approvals view lists them as "queued" cards — visible and cancellable
 * (skip = un-approve) until the send actually happens.
 */
export async function listApprovedDm(): Promise<QueueDmItem[]> {
  const rows = await contactRepo.listWithJobByLinkedinStatus('DM_APPROVED');
  const checks = await employerCheckByContact(rows.map((r) => r.id));
  const failures = await failureInfoByContact(
    rows.map((r) => r.id),
    'dm',
  );
  const items: QueueDmItem[] = [];
  for (const r of rows) {
    if (!r.linkedinUrl || !r.linkedinDmDraft) {
      logger.error(
        { contactId: r.id, hasUrl: r.linkedinUrl !== null },
        'queue: DM_APPROVED contact missing url or draft — approval invariant violated',
      );
      continue;
    }
    items.push({
      contactId: r.id,
      name: r.name,
      title: r.title,
      linkedinUrl: r.linkedinUrl,
      runId: r.runId,
      companyName: r.job.companyName,
      jobTitle: r.job.jobTitle,
      draft: r.linkedinDmDraft,
      ...(checks.get(r.id) ?? {}),
      ...(failures.get(r.id) ?? {}),
    });
  }
  return items;
}

// ─── mark-sent ──────────────────────────────────────────────────────────────

/** One row in the Needs-review list: a CONNECTED contact whose DM draft
 *  was blocked because LinkedIn's experience section names a different
 *  current employer than the job's company (Dec 19 2026). */
export interface QueueNeedsReviewItem extends QueueConnectItem {
  readonly profileCompany: string;
  readonly allCurrent: readonly string[];
}

/** CONNECTED contacts with a recorded employer mismatch awaiting the
 *  user's call: Draft anyway (override) or Skip (decline). */
export async function listNeedsReview(): Promise<QueueNeedsReviewItem[]> {
  const rows = await contactRepo.listWithJobByLinkedinStatus('CONNECTED');
  if (rows.length === 0) return [];
  const events = await eventRepo.listByContactsAndTypes(
    rows.map((r) => r.id),
    ['employer_mismatch'],
  );
  const latestByContact = new Map<number, (typeof events)[number]>();
  for (const e of events) latestByContact.set(e.contactId, e); // ordered asc
  const items: QueueNeedsReviewItem[] = [];
  for (const r of rows) {
    const e = latestByContact.get(r.id);
    if (!e || !r.linkedinUrl) continue;
    const payload = e.payload as {
      profileCompany?: string;
      allCurrent?: string[];
    };
    items.push({
      contactId: r.id,
      name: r.name,
      title: r.title,
      linkedinUrl: r.linkedinUrl,
      runId: r.runId,
      companyName: r.job.companyName,
      jobTitle: r.job.jobTitle,
      profileCompany: payload.profileCompany ?? 'unknown',
      allCurrent: payload.allCurrent ?? [],
    });
  }
  return items;
}

/** One row in the Unverified-sends list (Dec 20 2026 reconciliation): a
 *  CONNECT_SENT contact that LinkedIn's own Sent-invitations ledger does
 *  NOT list, whose profile is not 1st-degree — the invite expired, was
 *  withdrawn, or was never actually sent. Surfaced loudly so "our DB says
 *  sent" is never silently trusted over LinkedIn. */
export interface QueueUnverifiedSendItem extends QueueConnectItem {
  readonly flaggedAt: string;
  readonly profileDegree?: string | undefined;
}

/** CONNECT_SENT contacts flagged `linkedin_send_unverified` by the poller's
 *  reconciliation pass. The flag clears naturally when the contact leaves
 *  CONNECT_SENT (accepted after all, re-queued, or expired). */
export async function listUnverifiedSends(): Promise<QueueUnverifiedSendItem[]> {
  const rows = await contactRepo.listWithJobByLinkedinStatus('CONNECT_SENT');
  if (rows.length === 0) return [];
  const events = await eventRepo.listByContactsAndTypes(
    rows.map((r) => r.id),
    ['linkedin_send_unverified'],
  );
  const latestByContact = new Map<number, (typeof events)[number]>();
  for (const e of events) latestByContact.set(e.contactId, e); // ordered asc
  const items: QueueUnverifiedSendItem[] = [];
  for (const r of rows) {
    const e = latestByContact.get(r.id);
    if (!e || !r.linkedinUrl) continue;
    const payload = e.payload as { profileDegree?: string };
    items.push({
      contactId: r.id,
      name: r.name,
      title: r.title,
      linkedinUrl: r.linkedinUrl,
      runId: r.runId,
      companyName: r.job.companyName,
      jobTitle: r.job.jobTitle,
      flaggedAt: new Date(e.createdAt).toISOString(),
      ...(payload.profileDegree !== undefined
        ? { profileDegree: payload.profileDegree }
        : {}),
    });
  }
  return items;
}

export type RequeueConnectResult =
  | { status: 'ok'; contactId: number; from: LinkedinStatus }
  | { status: 'contact_not_found'; contactId: number }
  | {
      status: 'illegal_state';
      contactId: number;
      currentStatus: LinkedinStatus;
    };

/** Put an unverified send (or a false skip) back in the connect queue:
 *  appends `skip_reverted` → CONNECT_DRAFTED, so the scheduler (or the
 *  user) sends a fresh invitation. The original events stay in the log. */
export async function requeueConnect(
  contactId: number,
): Promise<RequeueConnectResult> {
  const contact = await contactRepo.getById(contactId);
  if (!contact) return { status: 'contact_not_found', contactId };
  const event = makeEvent('skip_reverted', {
    kind: 'connect',
    reason: 'unverified_send_requeued_by_user',
  });
  if (!canApplyLinkedinEvent(contact.linkedinStatus, event)) {
    return {
      status: 'illegal_state',
      contactId,
      currentStatus: contact.linkedinStatus,
    };
  }
  const next = nextLinkedinStatus(contact.linkedinStatus, event);
  await eventRepo.append(contactId, event);
  await contactRepo.updateLinkedinStatus(contactId, next);
  logger.info(
    { contactId, from: contact.linkedinStatus, to: next },
    'queue: unverified send re-queued for a fresh connect',
  );
  return { status: 'ok', contactId, from: contact.linkedinStatus };
}

export type DraftAnywayResult =
  | { status: 'ok'; contactId: number; renderedBody: string }
  | { status: 'contact_not_found'; contactId: number }
  | { status: 'illegal_state'; contactId: number; currentStatus: LinkedinStatus }
  | { status: 'draft_failed'; contactId: number; reason: string };

/** User overrode a recorded employer mismatch: draft the DM anyway. The
 *  draft event carries employerCheck:'override' so the approval card can
 *  show the decision was conscious. */
export async function draftAnyway(contactId: number): Promise<DraftAnywayResult> {
  const contact = await contactRepo.getById(contactId);
  if (!contact) return { status: 'contact_not_found', contactId };
  if (contact.linkedinStatus !== 'CONNECTED') {
    return {
      status: 'illegal_state',
      contactId,
      currentStatus: contact.linkedinStatus,
    };
  }
  const { autoDraftDmForContact } = await import('./dmDraftRenderer.js');
  const outcome = await autoDraftDmForContact(contact, {
    skipEmployerCheck: true,
  });
  if (outcome.status === 'drafted') {
    return { status: 'ok', contactId, renderedBody: outcome.renderedBody };
  }
  return { status: 'draft_failed', contactId, reason: outcome.skipReason };
}

export type MarkSentKind = 'connect' | 'dm';

export interface MarkSentInput {
  readonly contactId: number;
  readonly kind: MarkSentKind;
}

export type MarkSentResult =
  | {
      status: 'ok';
      contactId: number;
      kind: MarkSentKind;
      from: LinkedinStatus;
      to: LinkedinStatus;
    }
  | {
      status: 'contact_not_found';
      contactId: number;
    }
  | {
      status: 'already_sent';
      contactId: number;
      kind: MarkSentKind;
      currentStatus: LinkedinStatus;
    }
  | {
      status: 'illegal_state';
      contactId: number;
      kind: MarkSentKind;
      currentStatus: LinkedinStatus;
    };

/**
 * Record that the user manually sent the connect request / DM on LinkedIn.
 *
 * Idempotency rules match the inbound poller:
 *   - current already equals target → `already_sent` (no event append)
 *   - state machine forbids the transition → `illegal_state`
 *   - otherwise append the event + flip the status cache
 */
export async function markSent(input: MarkSentInput): Promise<MarkSentResult> {
  const contact = await contactRepo.getById(input.contactId);
  if (!contact) {
    return { status: 'contact_not_found', contactId: input.contactId };
  }

  const event =
    input.kind === 'connect'
      ? makeEvent('linkedin_connect_sent', {})
      : makeEvent('linkedin_dm_sent', {});

  if (!canApplyLinkedinEvent(contact.linkedinStatus, event)) {
    logger.info(
      {
        contactId: contact.id,
        currentStatus: contact.linkedinStatus,
        kind: input.kind,
      },
      'queue: markSent rejected — illegal transition for current status',
    );
    return {
      status: 'illegal_state',
      contactId: contact.id,
      kind: input.kind,
      currentStatus: contact.linkedinStatus,
    };
  }

  const nextStatus = nextLinkedinStatus(contact.linkedinStatus, event);
  if (nextStatus === contact.linkedinStatus) {
    // Already at target — double-click, retry after a page refresh, etc.
    // No new event. Report the no-op so the UI can show "already sent"
    // instead of "sent now".
    return {
      status: 'already_sent',
      contactId: contact.id,
      kind: input.kind,
      currentStatus: contact.linkedinStatus,
    };
  }

  await eventRepo.append(contact.id, event);
  await contactRepo.updateLinkedinStatus(contact.id, nextStatus);
  logger.info(
    {
      contactId: contact.id,
      kind: input.kind,
      from: contact.linkedinStatus,
      to: nextStatus,
    },
    'queue: markSent applied',
  );

  return {
    status: 'ok',
    contactId: contact.id,
    kind: input.kind,
    from: contact.linkedinStatus,
    to: nextStatus,
  };
}


// ─── mark-skipped ───────────────────────────────────────────────────────────

export type MarkSkippedKind = 'dm';

export interface MarkSkippedInput {
  readonly contactId: number;
  readonly kind: MarkSkippedKind;
}

export type MarkSkippedResult =
  | {
      status: 'ok';
      contactId: number;
      kind: MarkSkippedKind;
      from: LinkedinStatus;
      to: LinkedinStatus;
    }
  | {
      status: 'contact_not_found';
      contactId: number;
    }
  | {
      status: 'already_skipped';
      contactId: number;
      kind: MarkSkippedKind;
      currentStatus: LinkedinStatus;
    }
  | {
      status: 'illegal_state';
      contactId: number;
      kind: MarkSkippedKind;
      currentStatus: LinkedinStatus;
    };

/**
 * User explicitly skipped a drafted outreach. For now DM-only — the Queue
 * UI's Skip CTA only appears on DM cards; Connect-side skip is deferred
 * until there's a user ask.
 *
 * Semantics: contact's `linkedin_status` flips to `SKIPPED` (terminal); a
 * `queue_skipped` event with `{ kind: 'dm' }` is appended for audit. The
 * stored `linkedin_dm_draft` is intentionally left in place — if we ever
 * build an un-skip flow, the text is preserved. The reconciler ignores
 * SKIPPED rows (its SQL filter is `WHERE linkedin_status = 'CONNECTED'`).
 *
 * Idempotency mirrors `markSent`: already SKIPPED → `already_skipped`
 * no-op, no duplicate event; illegal from any other state → `illegal_state`.
 */
export async function markSkipped(
  input: MarkSkippedInput,
): Promise<MarkSkippedResult> {
  const contact = await contactRepo.getById(input.contactId);
  if (!contact) {
    return { status: 'contact_not_found', contactId: input.contactId };
  }

  const event = makeEvent('queue_skipped', { kind: input.kind });

  if (!canApplyLinkedinEvent(contact.linkedinStatus, event)) {
    logger.info(
      {
        contactId: contact.id,
        currentStatus: contact.linkedinStatus,
        kind: input.kind,
      },
      'queue: markSkipped rejected — illegal transition for current status',
    );
    return {
      status: 'illegal_state',
      contactId: contact.id,
      kind: input.kind,
      currentStatus: contact.linkedinStatus,
    };
  }

  const nextStatus = nextLinkedinStatus(contact.linkedinStatus, event);
  if (nextStatus === contact.linkedinStatus) {
    // Already at SKIPPED. Idempotent no-op — don't bloat the event log
    // with duplicate skips when the user double-clicks or reloads.
    return {
      status: 'already_skipped',
      contactId: contact.id,
      kind: input.kind,
      currentStatus: contact.linkedinStatus,
    };
  }

  await eventRepo.append(contact.id, event);
  await contactRepo.updateLinkedinStatus(contact.id, nextStatus);
  logger.info(
    {
      contactId: contact.id,
      kind: input.kind,
      from: contact.linkedinStatus,
      to: nextStatus,
    },
    'queue: markSkipped applied',
  );

  return {
    status: 'ok',
    contactId: contact.id,
    kind: input.kind,
    from: contact.linkedinStatus,
    to: nextStatus,
  };
}
