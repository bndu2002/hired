/**
 * Pure state-machine projections for contact status columns.
 *
 * The `events` table is the source of truth (D3). `contacts.linkedin_status`
 * and `contacts.gmail_status` are DERIVED CACHES — reconstructable by
 * replaying every event for a given contact in chronological order through
 * `projectLinkedinStatus` / `projectGmailStatus`.
 *
 * This file is in core/ and is strictly pure: no I/O, no logger, no DB. It
 * takes AppEvent objects in and returns status strings out. Tests cover
 * every transition path.
 *
 * Design choices worth knowing:
 *
 *   - Idempotent repeats are allowed. If a `linkedin_connect_sent` arrives
 *     when we're already CONNECT_SENT (duplicate webhook, retry, etc.) we
 *     return the current state unchanged rather than throw. Replaying the
 *     event log must be deterministic even with legal-but-redundant events.
 *
 *   - Illegal BACKWARD transitions throw. A `linkedin_connect_drafted` event
 *     when we're already CONNECTED is a bug — the event writer created a
 *     nonsensical row and we want it to fail loud so we notice. This is the
 *     "programmer error" case from coding-standards.md § error handling.
 *
 *   - Forward-skipping is allowed where the design permits. `CONNECT_DRAFTED
 *     → CONNECT_SENT` is normal; so is `PENDING → CONNECT_SENT` (if the
 *     orchestrator skips the drafted step and goes straight to sending). The
 *     per-event allowlists below encode what "forward" means for each event.
 *
 *   - Events the status doesn't care about (discovery, email verify,
 *     scheduling events) return the current state unchanged. The projection
 *     reduces the entire event stream regardless; irrelevant events are
 *     no-ops.
 */

import type { AppEvent, GmailStatus, LinkedinStatus } from '@hired/types';

// ─── LinkedIn state machine ─────────────────────────────────────────────────

/**
 * For a LinkedIn-affecting event, the set of statuses that can legally
 * transition INTO its target. If current is in `from`, we move to `to`. If
 * current is already `to`, no-op. Anything else throws.
 */
const LINKEDIN_TRANSITIONS: Readonly<
  Record<
    | 'linkedin_connect_drafted'
    | 'linkedin_connect_sent'
    | 'linkedin_acceptance_detected'
    | 'linkedin_dm_drafted'
    | 'linkedin_dm_approved'
    | 'linkedin_dm_sent'
    | 'outreach_expired'
    | 'skip_reverted',
    { readonly from: ReadonlySet<LinkedinStatus>; readonly to: LinkedinStatus }
  >
> = {
  linkedin_connect_drafted: {
    from: new Set(['PENDING']),
    to: 'CONNECT_DRAFTED',
  },
  linkedin_connect_sent: {
    // SKIPPED is included for reconciliation auto-correction (Dec 20 2026):
    // the sent-ledger pass found a pending invite on LinkedIn for a contact
    // the automation had skipped ("no Connect action found" during the SDUI
    // breakages) — the skip was false, the send real. Only automation skips
    // (queue_skipped with via='linkedin_mcp') are corrected; user dismissals
    // are never resurrected (poller checks origin before applying).
    from: new Set(['PENDING', 'CONNECT_DRAFTED', 'SKIPPED']),
    to: 'CONNECT_SENT',
  },
  linkedin_acceptance_detected: {
    // Legal from both CONNECT_DRAFTED and CONNECT_SENT.
    //
    // Why CONNECT_DRAFTED is included: the user flow has a human step
    // between "we drafted this connect" and "we recorded that it was sent"
    // — Vandana opens LinkedIn, clicks Connect herself, comes back to the
    // dashboard and clicks "Mark connect sent". It's easy to forget the
    // second half. If LinkedIn delivers an acceptance email while we're
    // still at CONNECT_DRAFTED, we KNOW the connect was sent (nothing
    // else explains the acceptance), so refusing the transition would
    // leave perfectly valid data stranded. The poller handler synthesizes
    // a `linkedin_connect_sent` event right before the acceptance so the
    // append-only log still reads: drafted → sent → accepted. See
    // design.md § 11 'Changed from spec'.
    // DECLINED is included for RESURRECTION (expiry hygiene): LinkedIn
    // invites stay live for months, so an acceptance can land long after
    // the expiry sweep stopped polling the contact. The Gmail notification
    // path still catches it, and the contact comes back to life here.
    from: new Set(['CONNECT_DRAFTED', 'CONNECT_SENT', 'DECLINED']),
    to: 'CONNECTED',
  },
  linkedin_dm_drafted: {
    from: new Set(['CONNECTED']),
    to: 'DM_DRAFTED',
  },
  linkedin_dm_approved: {
    // The D11 human gate (phase-8.6): only a drafted DM can be approved.
    from: new Set(['DM_DRAFTED']),
    to: 'DM_APPROVED',
  },
  linkedin_dm_sent: {
    // DM_APPROVED → DM_SENT is the automated path (scheduler → MCP send).
    // CONNECTED / DM_DRAFTED → DM_SENT stays legal for the manual fallback
    // (the user sent it themselves on LinkedIn and marked it in the Queue).
    from: new Set(['CONNECTED', 'DM_DRAFTED', 'DM_APPROVED']),
    to: 'DM_SENT',
  },
  outreach_expired: {
    // Lifecycle hygiene: unaccepted invites and silent conversations stop
    // being polled. The expiry sweep (services/outreachExpiry.ts) is the
    // only writer. DECLINED is resurrectable — see the acceptance/reply
    // from-sets below.
    from: new Set(['CONNECT_SENT', 'DM_SENT']),
    to: 'DECLINED',
  },
  skip_reverted: {
    // Repairs a FALSE automation outcome (e.g. the Dec 17 stale
    // Connect-link detection): a skip that should have been a send, or a
    // CONNECT_SENT recorded off a misread "pending" when no invitation
    // ever existed on LinkedIn. Puts the contact back in the connect
    // queue; the original queue_skipped / linkedin_connect_sent event
    // stays in the log. payload.reason names the false outcome.
    from: new Set(['SKIPPED', 'CONNECT_SENT']),
    to: 'CONNECT_DRAFTED',
  },
};

/** Statuses from which a received DM counts as a reply. DM_APPROVED is
 *  included: they can message us first while our approved DM waits its
 *  turn in the send queue. DECLINED is included for resurrection: a late
 *  reply after the expiry sweep gave up still counts. */
const LINKEDIN_REPLY_FROM: ReadonlySet<LinkedinStatus> = new Set([
  'CONNECTED',
  'DM_DRAFTED',
  'DM_APPROVED',
  'DM_SENT',
  'DECLINED',
  'REPLIED',
]);

/**
 * Statuses from which a contact can be SKIPPED, per `queue_skipped` kind.
 *
 *   kind 'dm'      — the user hit Skip on a drafted DM (Queue UI, phase-5.3c).
 *   kind 'connect' — the D11 connect automation found the profile can never
 *                    take a connection request (`follow_only`,
 *                    `connect_unavailable`, …) or the stored URL has no
 *                    usable username. Wired in phase-8.4; the Connect tab
 *                    still has no user-facing Skip CTA.
 */
const LINKEDIN_DM_SKIP_FROM: ReadonlySet<LinkedinStatus> = new Set([
  'DM_DRAFTED',
  // Un-approve / cancel before the scheduler sends (phase-8.6, design.md § 6).
  'DM_APPROVED',
  // Employer-mismatch decline (Dec 19 2026): verification blocked the DM
  // draft while the contact sat CONNECTED; the user chose not to message
  // this person at all.
  'CONNECTED',
]);
const LINKEDIN_CONNECT_SKIP_FROM: ReadonlySet<LinkedinStatus> = new Set([
  'CONNECT_DRAFTED',
]);

/**
 * Apply one event to the current LinkedIn status. Returns the new status.
 * Non-LinkedIn events pass through unchanged.
 *
 * @throws if the event implies an illegal backward transition.
 */
export function nextLinkedinStatus(
  current: LinkedinStatus,
  event: AppEvent,
): LinkedinStatus {
  // reply_received is cross-channel — only apply when channel is linkedin.
  if (event.type === 'reply_received') {
    if (event.payload.channel !== 'linkedin') return current;
    if (current === 'REPLIED') return current; // idempotent
    if (!LINKEDIN_REPLY_FROM.has(current)) {
      throw new Error(
        `linkedin state machine: illegal transition ${current} + reply_received(linkedin)`,
      );
    }
    return 'REPLIED';
  }

  // queue_skipped — kind picks which statuses may skip (see the sets above).
  // kind 'followup' dismisses only the follow-up lifecycle (§ 8.7) and
  // kind 'nudge' only the conversation-nudge lifecycle (Dec 25 2026): the
  // contact's own status never changes, so both are pass-throughs here.
  if (event.type === 'queue_skipped') {
    if (event.payload.kind === 'followup' || event.payload.kind === 'nudge') {
      return current;
    }
    const skipFrom =
      event.payload.kind === 'dm'
        ? LINKEDIN_DM_SKIP_FROM
        : LINKEDIN_CONNECT_SKIP_FROM;
    if (current === 'SKIPPED') return current; // idempotent
    if (!skipFrom.has(current)) {
      throw new Error(
        `linkedin state machine: illegal transition ${current} + queue_skipped(${event.payload.kind})`,
      );
    }
    return 'SKIPPED';
  }

  // Non-LinkedIn events never change linkedin_status.
  if (!(event.type in LINKEDIN_TRANSITIONS)) return current;

  const rule =
    LINKEDIN_TRANSITIONS[event.type as keyof typeof LINKEDIN_TRANSITIONS];
  if (current === rule.to) return current; // idempotent
  if (!rule.from.has(current)) {
    throw new Error(
      `linkedin state machine: illegal transition ${current} + ${event.type}`,
    );
  }
  return rule.to;
}

/**
 * Replay a full event stream in chronological order to compute the current
 * LinkedIn status. The empty stream yields PENDING.
 */
export function projectLinkedinStatus(
  events: readonly AppEvent[],
): LinkedinStatus {
  let status: LinkedinStatus = 'PENDING';
  for (const event of events) {
    status = nextLinkedinStatus(status, event);
  }
  return status;
}

// ─── Gmail state machine ────────────────────────────────────────────────────
//
// TODO(phase-4.4) — Gmail dispatch gaps per drift audit M5:
//
//   1. `gmail_bounced` currently only legal from SENT. The spec's intent
//      (requirements.md § 4-ish + design.md § 10) is that a bounce event
//      is possible from any post-send state, including an edge where the
//      SMTP response fires back faster than we flip the cache to SENT.
//      Open question: do we need QUEUED → BOUNCED, or do we guarantee the
//      cache flip happens first? Decide when wiring Phase 4.4 send.
//
//   2. No `gmail_failed` event or FAILED gmail status exists yet. When
//      Gmail dispatch lands and the Gmail API returns a non-bounce error
//      (quota, auth revoked, 5xx), we need:
//        - a new event type in @hired/types: `gmail_failed: { reason }`
//        - a new terminal status 'FAILED' (or reuse something) in GmailStatus
//        - a transition rule here: QUEUED | SENT → FAILED on gmail_failed
//      Design doc expects this; code doesn't model it; shipping Phase 4.4
//      without closing this gap would crash the orchestrator on the first
//      non-success Gmail response.
//
// Both items are blockers for Phase 4.4 ("Gmail send"), not for the current
// LinkedIn-only path. Flagged here so a reader of this file notices before
// they wire the Gmail orchestrator.

const GMAIL_TRANSITIONS: Readonly<
  Record<
    'gmail_queued' | 'gmail_sent' | 'gmail_bounced',
    { readonly from: ReadonlySet<GmailStatus>; readonly to: GmailStatus }
  >
> = {
  gmail_queued: {
    from: new Set(['PENDING']),
    to: 'QUEUED',
  },
  gmail_sent: {
    // Allow skipping QUEUED (orchestrator may send without an explicit queue
    // step for small runs).
    from: new Set(['PENDING', 'QUEUED']),
    to: 'SENT',
  },
  gmail_bounced: {
    from: new Set(['SENT']),
    to: 'BOUNCED',
  },
};

/** Statuses from which a received email reply counts as REPLIED. */
const GMAIL_REPLY_FROM: ReadonlySet<GmailStatus> = new Set(['SENT', 'REPLIED']);

/**
 * Apply one event to the current Gmail status. Returns the new status.
 * Non-Gmail events pass through unchanged.
 *
 * @throws if the event implies an illegal backward transition.
 */
export function nextGmailStatus(
  current: GmailStatus,
  event: AppEvent,
): GmailStatus {
  if (event.type === 'reply_received') {
    if (event.payload.channel !== 'gmail') return current;
    if (current === 'REPLIED') return current;
    if (!GMAIL_REPLY_FROM.has(current)) {
      throw new Error(
        `gmail state machine: illegal transition ${current} + reply_received(gmail)`,
      );
    }
    return 'REPLIED';
  }

  if (!(event.type in GMAIL_TRANSITIONS)) return current;

  const rule = GMAIL_TRANSITIONS[event.type as keyof typeof GMAIL_TRANSITIONS];
  if (current === rule.to) return current;
  if (!rule.from.has(current)) {
    throw new Error(
      `gmail state machine: illegal transition ${current} + ${event.type}`,
    );
  }
  return rule.to;
}

export function projectGmailStatus(events: readonly AppEvent[]): GmailStatus {
  let status: GmailStatus = 'PENDING';
  for (const event of events) {
    status = nextGmailStatus(status, event);
  }
  return status;
}

// ─── pre-flight validation (used by the poller/orchestrator before append) ──

/**
 * Non-throwing check: can this event be legally applied given the current
 * status? Used by orchestrator code to decide whether to append an event or
 * skip (e.g., a duplicate webhook arrives — we want to skip, not blow up).
 */
export function canApplyLinkedinEvent(
  current: LinkedinStatus,
  event: AppEvent,
): boolean {
  try {
    nextLinkedinStatus(current, event);
    return true;
  } catch {
    return false;
  }
}

export function canApplyGmailEvent(
  current: GmailStatus,
  event: AppEvent,
): boolean {
  try {
    nextGmailStatus(current, event);
    return true;
  } catch {
    return false;
  }
}
