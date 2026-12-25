/**
 * Append-only event log types.
 *
 * The `events` table is the source of truth (D3). Status columns on `contacts`
 * are derived caches that can be recomputed by replaying events in order.
 *
 * See `.kiro/specs/hired/design.md § 5-6` for the full type-to-payload map.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Payload shapes, one per event type
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Map of event type names to their expected payload shapes. The source of
 * truth for both server (writes events) and web (reads them). Keeping this
 * exhaustive means TypeScript catches typos at compile time.
 */
export interface EventPayloads {
  // Discovery / selection
  contact_discovered: {
    discoveredVia: string;              // adapter name
    rawFields?: Record<string, unknown>; // whatever the adapter returned
  };
  contact_selected: {
    gmail: boolean;
    linkedin: boolean;
  };

  // Email path
  email_find_attempted: {
    foundVia: string;                   // adapter name
    success: boolean;
  };
  email_found: {
    email: string;
    foundVia: string;
    confidence: 'high' | 'medium' | 'low';
  };
  email_not_found: {
    reason: string;
  };
  email_verified: {
    verifiedVia: string;                // adapter name
    status: 'valid' | 'accept_all' | 'unknown';
  };
  email_unverifiable: {
    verifiedVia: string;
    status: 'invalid' | 'accept_all' | 'unknown';
    reason?: string;
  };
  gmail_queued: {
    templateId?: string;
  };
  gmail_sent: {
    threadId: string;
    messageId: string;
  };
  gmail_bounced: {
    threadId: string;
    reason: string;
  };

  // LinkedIn path (Flow B)
  linkedin_connect_drafted: Record<string, never>;        // no payload needed
  linkedin_connect_sent: {
    /** 'linkedin_mcp' when the D11 automation sent it; absent for manual
     *  Queue sends. Cap accounting filters on 'linkedin_mcp' EXACTLY
     *  (design.md § 11) — 'sent_reconciliation' marks a synthesized
     *  correction (the invite already existed on LinkedIn's Sent ledger
     *  while our status said SKIPPED) and never consumes caps. */
    via?: 'linkedin_mcp' | 'sent_reconciliation';
    /** Raw `connect_with_person` status for the audit trail — 'connected'
     *  (this call sent it), 'pending' (invite was already outstanding),
     *  'already_connected' / 'accepted' (event is synthesized so the log
     *  reads drafted → sent → accepted), 'ledger_present' (reconciliation
     *  found the invite on the Sent page). */
    mcpStatus?: string;
  };
  linkedin_acceptance_detected: {
    /** Set when detected from a LinkedIn notification email (Gmail poller). */
    fromGmailMessageId?: string;
    /** 'linkedin_mcp' — per-profile degree re-read; 'sent_reconciliation' —
     *  the invite left LinkedIn's Sent ledger and the profile confirmed
     *  1st-degree (Dec 20 2026 reconciliation pass). */
    via?: 'linkedin_mcp' | 'sent_reconciliation';
    mcpStatus?: string;
  };
  /** Reconciliation found a CONNECT_SENT contact MISSING from LinkedIn's
   *  own Sent-invitations ledger while their profile is NOT 1st-degree:
   *  the invite expired, was withdrawn, or was never actually sent (the
   *  Dec 17-19 silent-drain class). Append-only; never a transition — the
   *  contact stays CONNECT_SENT and surfaces in the queue's unverified
   *  list until re-queued, accepted after all, or expired. */
  linkedin_send_unverified: {
    via: 'sent_reconciliation';
    reason: 'missing_from_sent_ledger';
    /** Connection degree the confirming profile read parsed, if any. */
    profileDegree?: string;
  };
  linkedin_dm_drafted: {
    renderedBody: string;
    /** Employer verification outcome at draft time (Dec 19 2026, Sathya
     *  incident): 'verified' — LinkedIn experience names the job's
     *  company; 'unverifiable' — profile gave nothing parseable / MCP
     *  unavailable (draft proceeds, flagged); 'override' — user drafted
     *  past a recorded mismatch. */
    employerCheck?: 'verified' | 'unverifiable' | 'override';
    /** The current employer parsed from the profile, when one was. */
    profileCompany?: string;
  };
  /** An automation action attempt FAILED without changing the contact's
   *  status (retriable error, or the circuit breaker tripped on it). The
   *  queue UI aggregates these per contact so a stuck profile is loudly
   *  visible instead of looking merely slow (Dec 19 2026: Ritu's DM
   *  failed silently for 20 hours). Append-only; never a transition. */
  linkedin_action_failed: {
    kind: 'connect' | 'dm' | 'followup';
    reason: string;
    outcome: 'retriable' | 'breaker_tripped';
  };

  /** Employer verification FAILED: the contact's current employer on
   *  LinkedIn does not match the job's company (normalized exact match).
   *  No DM is drafted; the contact stays CONNECTED and surfaces in the
   *  queue's needs-review list until the user overrides or skips. */
  employer_mismatch: {
    profileCompany: string;
    jobCompany: string;
    /** Every current employer parsed, newest first. */
    allCurrent: string[];
    via: 'linkedin_experience';
  };
  /** The D11 human gate: the user approved this exact text for sending.
   *  The scheduler sends ONLY what an approval event carries. */
  linkedin_dm_approved: {
    approvedText: string;
    /** User also approved sending the resume as a follow-on file message
     *  in the same thread (Dec 2026 resume feature). */
    attachResume?: boolean;
  };
  linkedin_dm_sent: {
    /** 'linkedin_mcp' when the automation sent it; absent for manual sends. */
    via?: 'linkedin_mcp';
    /** LinkedIn messaging thread id from the send result, when returned. */
    threadId?: string;
    /** Present only when a resume attachment was requested: whether the
     *  file message actually dispatched after the text DM. */
    resumeAttached?: boolean;
    /** Why the attachment didn't dispatch, when resumeAttached is false. */
    resumeAttachNote?: string;
  };

  // Reply handling
  reply_received: {
    channel: 'gmail' | 'linkedin';
    snippet: string;
    /** 'mcp_inbox' when the D11 LinkedIn MCP poller detected it; absent for
     *  the Gmail-notification path. */
    via?: string;
    /** LinkedIn messaging thread id the reply was read from. */
    threadId?: string;
    /** Cleaned full-thread text at detection time — the Responses tab's
     *  expandable conversation view reads this (design.md § 11). */
    threadSnapshot?: string;
  };
  reply_classified: {
    sentiment: 'POSITIVE' | 'NEGATIVE';
    intent: string;
  };

  // ── conversation watching (Dec 25 2026 — her locked policy) ──
  /** Manual override of the thread-watch auto rules, or the automatic
   *  re-arm when a stopped contact messages again. Latest event wins;
   *  'user' beats the auto rules in BOTH directions. */
  thread_watch_set: {
    on: boolean;
    via: 'user' | 'auto_reply_resume';
    reason?: string;
  };
  /** The watch pass re-read a thread and only OUR side changed (no new
   *  inbound): refresh the Responses tab's snapshot without recording a
   *  reply. Fixes the Sathya gap — her own sent apology never showed. */
  thread_snapshot_updated: {
    threadId: string;
    threadSnapshot: string;
  };

  // ── contextual nudges (stalled-positive threads — the Ganesh lane) ──
  /** LLM-drafted, thread-aware bump for a watched REPLIED contact whose
   *  conversation stalled. NEVER auto-sent: the human gate approves the
   *  exact text like every message-bearing send. One nudge per stall —
   *  drafting is blocked until a newer inbound message arrives. */
  nudge_drafted: {
    renderedBody: string;
    /** Their last message at draft time — the card shows it above the
     *  draft so wording AND timing can be judged together. */
    basedOnSnippet: string;
  };
  nudge_approved: {
    approvedText: string;
  };
  nudge_sent: {
    via?: 'linkedin_mcp';
    threadId?: string;
  };
  /** Phase 9 assisted reply (Dec 25 2026): SHE authored this text on the
   *  Responses card; the agent only delivered it into the stored thread.
   *  Never counts toward any cap — caps pace cold outreach, not her own
   *  conversations. Append-only; never a transition. */
  assisted_reply_sent: {
    via: 'linkedin_mcp';
    threadId: string;
    text: string;
  };

  // Follow-ups (D11 § 8.7 — tracked as events only; no status change, the
  // contact stays DM_SENT until REPLIED)
  followup_drafted: {
    renderedBody: string;
    /** When the cadence made it due (ISO). */
    dueAt: string;
    /** Which touch this is (1-based; max 2, Dec 25 2026). Absent on events
     *  older than rounds existed — treated as round 1. */
    round?: number;
  };
  followup_approved: {
    approvedText: string;
  };
  followup_sent: {
    via?: 'linkedin_mcp';
    threadId?: string;
    /** Which round went out (1-based). Absent on pre-rounds events. */
    round?: number;
  };

  /** Reverse a FALSE automation outcome (Dec 17 incident: stale
   *  Connect-link detection skipped five connectable profiles and
   *  recorded one CONNECT_SENT off a misread "pending" with no real
   *  invitation behind it). Legal from SKIPPED or CONNECT_SENT back to
   *  CONNECT_DRAFTED; written by repair tooling, the original
   *  queue_skipped / linkedin_connect_sent stays in the log
   *  (append-only, D3). */
  skip_reverted: {
    kind: 'connect';
    reason: string;
  };

  // Lifecycle expiry (D11 hygiene): stop polling long-dead outreach.
  // CONNECT_SENT → DECLINED when the invite sits unaccepted past the
  // window; DM_SENT → DECLINED when the conversation stays silent after
  // the follow-up flow finished. DECLINED is NOT a dead end: a late
  // acceptance or reply resurrects the contact (state-machine tolerance).
  outreach_expired: {
    reason: 'connect_not_accepted' | 'no_reply';
    afterDays: number;
  };

  // User-driven
  marked_as_interview: {
    note?: string;
  };
  queue_skipped: {
    /** 'followup' dismisses a drafted/approved follow-up WITHOUT changing
     *  the contact's status (the contact stays DM_SENT; only the follow-up
     *  lifecycle ends). 'nudge' does the same for a conversation nudge
     *  (the contact stays REPLIED). 'connect'/'dm' flip the contact to
     *  SKIPPED. */
    kind: 'connect' | 'dm' | 'followup' | 'nudge';
    /** Why automation skipped it (the MCP status / human-readable cause);
     *  absent when the user clicked Skip themselves. */
    reason?: string;
    via?: 'linkedin_mcp';
  };
  run_completed: Record<string, never>;
}

/** All known event type names, derived from the payload map. */
export type EventType = keyof EventPayloads;

/**
 * A fully-typed event. Discriminated union: narrowing on `type` reveals the
 * exact payload shape. Use this in switch statements for exhaustive handling.
 *
 *   switch (event.type) {
 *     case 'contact_discovered':  // event.payload.discoveredVia is string
 *     case 'email_found':         // event.payload.email is string
 *   }
 */
export type AppEvent = {
  [K in EventType]: { type: K; payload: EventPayloads[K] };
}[EventType];

/** As persisted in the `events` table. */
export interface EventRow {
  id: number;
  contactId: number;
  eventType: EventType;
  payload: Record<string, unknown>;   // JSONB; narrowed by eventType at read time
  createdAt: string;                   // ISO timestamp
}
