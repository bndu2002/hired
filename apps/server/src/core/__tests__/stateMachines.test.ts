import { describe, expect, it } from 'vitest';
import type { AppEvent, GmailStatus, LinkedinStatus } from '@hired/types';
import {
  canApplyGmailEvent,
  canApplyLinkedinEvent,
  nextGmailStatus,
  nextLinkedinStatus,
  projectGmailStatus,
  projectLinkedinStatus,
} from '../stateMachines.js';

/**
 * Builders — one-liner event construction keeps tests readable. The payload
 * detail doesn't matter for most status transitions; we fill required fields
 * with placeholder values.
 */

function discovery(): AppEvent {
  return {
    type: 'contact_discovered',
    payload: { discoveredVia: 'openai_web_search' },
  };
}

function connectDrafted(): AppEvent {
  return { type: 'linkedin_connect_drafted', payload: {} };
}
function connectSent(): AppEvent {
  return { type: 'linkedin_connect_sent', payload: {} };
}
function acceptance(): AppEvent {
  return {
    type: 'linkedin_acceptance_detected',
    payload: { fromGmailMessageId: 'abc' },
  };
}
function dmDrafted(): AppEvent {
  return { type: 'linkedin_dm_drafted', payload: { renderedBody: 'hi' } };
}
function dmSent(): AppEvent {
  return { type: 'linkedin_dm_sent', payload: {} };
}
function dmApproved(): AppEvent {
  return {
    type: 'linkedin_dm_approved',
    payload: { approvedText: 'approved text' },
  };
}
function expired(reason: 'connect_not_accepted' | 'no_reply'): AppEvent {
  return { type: 'outreach_expired', payload: { reason, afterDays: 30 } };
}
function queueSkipped(kind: 'connect' | 'dm'): AppEvent {
  return { type: 'queue_skipped', payload: { kind } };
}
function skipReverted(): AppEvent {
  return {
    type: 'skip_reverted',
    payload: { kind: 'connect', reason: 'false outcome from stale detection' },
  };
}

function gmailQueued(): AppEvent {
  return { type: 'gmail_queued', payload: {} };
}
function gmailSent(): AppEvent {
  return {
    type: 'gmail_sent',
    payload: { threadId: 't1', messageId: 'm1' },
  };
}
function gmailBounced(): AppEvent {
  return {
    type: 'gmail_bounced',
    payload: { threadId: 't1', reason: 'User unknown' },
  };
}

function reply(channel: 'gmail' | 'linkedin'): AppEvent {
  return {
    type: 'reply_received',
    payload: { channel, snippet: 'yes thanks' },
  };
}

// ─── LinkedIn ───────────────────────────────────────────────────────────────

describe('nextLinkedinStatus — happy path transitions', () => {
  it('PENDING + connect_drafted → CONNECT_DRAFTED', () => {
    expect(nextLinkedinStatus('PENDING', connectDrafted())).toBe(
      'CONNECT_DRAFTED',
    );
  });

  it('CONNECT_DRAFTED + connect_sent → CONNECT_SENT', () => {
    expect(nextLinkedinStatus('CONNECT_DRAFTED', connectSent())).toBe(
      'CONNECT_SENT',
    );
  });

  it('PENDING + connect_sent → CONNECT_SENT (skip drafted)', () => {
    expect(nextLinkedinStatus('PENDING', connectSent())).toBe('CONNECT_SENT');
  });

  it('CONNECT_SENT + acceptance → CONNECTED', () => {
    expect(nextLinkedinStatus('CONNECT_SENT', acceptance())).toBe('CONNECTED');
  });

  it('SKIPPED + connect_sent → CONNECT_SENT (reconciliation correction, Dec 20 2026)', () => {
    // The sent-ledger reconciliation pass found a pending invitation on
    // LinkedIn for a contact the automation had skipped — the skip was
    // false (the SDUI silent-drain class), the send real. Only automation
    // skips get this correction; the poller checks queue_skipped's via
    // before applying.
    expect(nextLinkedinStatus('SKIPPED', connectSent())).toBe('CONNECT_SENT');
  });

  it('CONNECT_DRAFTED + acceptance → CONNECTED (user forgot to mark sent)', () => {
    // Real-world case: Vandana sent the connect on LinkedIn but didn't
    // click "Mark connect sent" in the dashboard. LinkedIn still emails
    // the acceptance, and we must not refuse to apply it — the acceptance
    // is itself evidence that the connect was sent. The poller handler
    // synthesizes a `linkedin_connect_sent` event alongside this to keep
    // the event log coherent; the state machine's job is just to accept
    // the transition.
    expect(nextLinkedinStatus('CONNECT_DRAFTED', acceptance())).toBe(
      'CONNECTED',
    );
  });

  it('canApplyLinkedinEvent accepts CONNECT_DRAFTED + acceptance', () => {
    expect(canApplyLinkedinEvent('CONNECT_DRAFTED', acceptance())).toBe(true);
  });

  it('DM_DRAFTED + queue_skipped(dm) → SKIPPED', () => {
    // User hit "Skip" on a DM card in the Queue UI. Terminal state;
    // reconciler ignores SKIPPED rows (its SQL filter is only CONNECTED).
    expect(
      nextLinkedinStatus('DM_DRAFTED', queueSkipped('dm')),
    ).toBe('SKIPPED');
  });

  it('SKIPPED + queue_skipped(dm) → SKIPPED (idempotent)', () => {
    expect(
      nextLinkedinStatus('SKIPPED', queueSkipped('dm')),
    ).toBe('SKIPPED');
  });

  it('CONNECT_DRAFTED + queue_skipped(connect) → SKIPPED (phase-8.4 automation)', () => {
    // The D11 connect automation writes this when the MCP reports the
    // profile can never take a connection request (follow_only,
    // connect_unavailable, …) or the stored URL has no usable username.
    expect(
      nextLinkedinStatus('CONNECT_DRAFTED', queueSkipped('connect')),
    ).toBe('SKIPPED');
  });

  it('SKIPPED + queue_skipped(connect) → SKIPPED (idempotent)', () => {
    expect(
      nextLinkedinStatus('SKIPPED', queueSkipped('connect')),
    ).toBe('SKIPPED');
  });

  it('CONNECT_SENT + queue_skipped(connect) throws (invite already out)', () => {
    expect(() =>
      nextLinkedinStatus('CONNECT_SENT', queueSkipped('connect')),
    ).toThrow(/illegal transition/);
  });

  it('PENDING + queue_skipped(connect) throws (nothing drafted to skip)', () => {
    expect(() =>
      nextLinkedinStatus('PENDING', queueSkipped('connect')),
    ).toThrow(/illegal transition/);
  });

  // ── D11 approval gate (phase-8.6) ──

  it('DM_DRAFTED + dm_approved → DM_APPROVED', () => {
    expect(nextLinkedinStatus('DM_DRAFTED', dmApproved())).toBe('DM_APPROVED');
  });

  it('DM_APPROVED + dm_sent → DM_SENT (the automated send)', () => {
    expect(nextLinkedinStatus('DM_APPROVED', dmSent())).toBe('DM_SENT');
  });

  it('DM_DRAFTED + dm_sent → DM_SENT still legal (manual fallback mode)', () => {
    expect(nextLinkedinStatus('DM_DRAFTED', dmSent())).toBe('DM_SENT');
  });

  it('DM_APPROVED + queue_skipped(dm) → SKIPPED (un-approve before send)', () => {
    expect(nextLinkedinStatus('DM_APPROVED', queueSkipped('dm'))).toBe(
      'SKIPPED',
    );
  });

  it('DM_APPROVED + reply → REPLIED (they messaged first)', () => {
    expect(nextLinkedinStatus('DM_APPROVED', reply('linkedin'))).toBe(
      'REPLIED',
    );
  });

  it('dm_approved from CONNECTED throws (nothing drafted to approve)', () => {
    expect(() => nextLinkedinStatus('CONNECTED', dmApproved())).toThrow(
      /illegal transition/,
    );
  });

  it('dm_approved from DM_SENT throws (too late to approve)', () => {
    expect(() => nextLinkedinStatus('DM_SENT', dmApproved())).toThrow(
      /illegal transition/,
    );
  });

  // ── outreach expiry + resurrection (lifecycle hygiene) ──

  it('CONNECT_SENT + outreach_expired → DECLINED (invite never accepted)', () => {
    expect(nextLinkedinStatus('CONNECT_SENT', expired('connect_not_accepted'))).toBe(
      'DECLINED',
    );
  });

  it('DM_SENT + outreach_expired → DECLINED (conversation went silent)', () => {
    expect(nextLinkedinStatus('DM_SENT', expired('no_reply'))).toBe('DECLINED');
  });

  it('DECLINED + outreach_expired → DECLINED (idempotent re-sweep)', () => {
    expect(nextLinkedinStatus('DECLINED', expired('no_reply'))).toBe('DECLINED');
  });

  it('outreach_expired from CONNECTED or REPLIED throws (live contacts never expire)', () => {
    expect(() => nextLinkedinStatus('CONNECTED', expired('no_reply'))).toThrow(
      /illegal transition/,
    );
    expect(() => nextLinkedinStatus('REPLIED', expired('no_reply'))).toThrow(
      /illegal transition/,
    );
  });

  it('RESURRECTION: DECLINED + acceptance → CONNECTED (late accept after expiry)', () => {
    expect(nextLinkedinStatus('DECLINED', acceptance())).toBe('CONNECTED');
  });

  it('RESURRECTION: DECLINED + reply(linkedin) → REPLIED (late reply after expiry)', () => {
    expect(nextLinkedinStatus('DECLINED', reply('linkedin'))).toBe('REPLIED');
  });

  // ── skip_reverted (repair of false automation outcomes, Dec 17 2026) ──

  it('SKIPPED + skip_reverted → CONNECT_DRAFTED (false skip repaired)', () => {
    expect(nextLinkedinStatus('SKIPPED', skipReverted())).toBe('CONNECT_DRAFTED');
  });

  it('CONNECT_SENT + skip_reverted → CONNECT_DRAFTED (false "pending" send repaired)', () => {
    expect(nextLinkedinStatus('CONNECT_SENT', skipReverted())).toBe(
      'CONNECT_DRAFTED',
    );
  });

  it('skip_reverted from live states throws (repair tool only unwinds false outcomes)', () => {
    expect(() => nextLinkedinStatus('CONNECTED', skipReverted())).toThrow(
      /illegal transition/,
    );
    expect(() => nextLinkedinStatus('REPLIED', skipReverted())).toThrow(
      /illegal transition/,
    );
  });

  it('CONNECTED + queue_skipped(dm) → SKIPPED (employer-mismatch decline, Dec 19 2026)', () => {
    expect(nextLinkedinStatus('CONNECTED', queueSkipped('dm'))).toBe('SKIPPED');
  });

  it('DM_SENT + queue_skipped(dm) throws (we already sent, nothing to skip)', () => {
    expect(() =>
      nextLinkedinStatus('DM_SENT', queueSkipped('dm')),
    ).toThrow(/illegal transition/);
  });

  it('CONNECTED + dm_drafted → DM_DRAFTED', () => {
    expect(nextLinkedinStatus('CONNECTED', dmDrafted())).toBe('DM_DRAFTED');
  });

  it('DM_DRAFTED + dm_sent → DM_SENT', () => {
    expect(nextLinkedinStatus('DM_DRAFTED', dmSent())).toBe('DM_SENT');
  });

  it('CONNECTED + dm_sent → DM_SENT (skip drafted)', () => {
    expect(nextLinkedinStatus('CONNECTED', dmSent())).toBe('DM_SENT');
  });

  it('DM_SENT + reply(linkedin) → REPLIED', () => {
    expect(nextLinkedinStatus('DM_SENT', reply('linkedin'))).toBe('REPLIED');
  });

  it('CONNECTED + reply(linkedin) → REPLIED (early reply before our DM)', () => {
    expect(nextLinkedinStatus('CONNECTED', reply('linkedin'))).toBe('REPLIED');
  });
});

describe('nextLinkedinStatus — idempotency', () => {
  it('CONNECT_SENT + connect_sent again → CONNECT_SENT (no-op)', () => {
    expect(nextLinkedinStatus('CONNECT_SENT', connectSent())).toBe(
      'CONNECT_SENT',
    );
  });

  it('CONNECTED + acceptance again → CONNECTED (no-op)', () => {
    expect(nextLinkedinStatus('CONNECTED', acceptance())).toBe('CONNECTED');
  });

  it('REPLIED + reply(linkedin) again → REPLIED (no-op)', () => {
    expect(nextLinkedinStatus('REPLIED', reply('linkedin'))).toBe('REPLIED');
  });
});

describe('nextLinkedinStatus — illegal transitions throw', () => {
  it('CONNECTED + connect_drafted throws (backward)', () => {
    expect(() => nextLinkedinStatus('CONNECTED', connectDrafted())).toThrow(
      /illegal transition/,
    );
  });

  it('PENDING + acceptance throws (we never sent an invite)', () => {
    expect(() => nextLinkedinStatus('PENDING', acceptance())).toThrow(
      /illegal transition/,
    );
  });

  it('PENDING + reply(linkedin) throws (nothing to reply to)', () => {
    expect(() => nextLinkedinStatus('PENDING', reply('linkedin'))).toThrow(
      /illegal transition/,
    );
  });

  it('CONNECT_SENT + dm_drafted throws (need acceptance first)', () => {
    expect(() => nextLinkedinStatus('CONNECT_SENT', dmDrafted())).toThrow(
      /illegal transition/,
    );
  });
});

describe('nextLinkedinStatus — passthroughs', () => {
  it('non-LinkedIn events do not change status', () => {
    expect(nextLinkedinStatus('CONNECT_SENT', discovery())).toBe(
      'CONNECT_SENT',
    );
    expect(nextLinkedinStatus('CONNECT_SENT', gmailSent())).toBe(
      'CONNECT_SENT',
    );
  });

  it('reply(gmail) does not change linkedin status', () => {
    expect(nextLinkedinStatus('DM_SENT', reply('gmail'))).toBe('DM_SENT');
  });
});

describe('projectLinkedinStatus — full stream replays', () => {
  it('empty stream → PENDING', () => {
    expect(projectLinkedinStatus([])).toBe('PENDING');
  });

  it('full happy path → REPLIED', () => {
    const events = [
      discovery(),
      connectDrafted(),
      connectSent(),
      acceptance(),
      dmDrafted(),
      dmSent(),
      reply('linkedin'),
    ];
    expect(projectLinkedinStatus(events)).toBe('REPLIED');
  });

  it('duplicate events in stream are idempotent', () => {
    const events = [
      connectSent(),
      connectSent(),
      acceptance(),
      acceptance(),
    ];
    expect(projectLinkedinStatus(events)).toBe('CONNECTED');
  });

  it('malformed stream (acceptance before invite) throws', () => {
    expect(() =>
      projectLinkedinStatus([discovery(), acceptance()]),
    ).toThrow(/illegal transition/);
  });
});

// ─── Gmail ──────────────────────────────────────────────────────────────────

describe('nextGmailStatus — happy path transitions', () => {
  it('PENDING + queued → QUEUED', () => {
    expect(nextGmailStatus('PENDING', gmailQueued())).toBe('QUEUED');
  });

  it('QUEUED + sent → SENT', () => {
    expect(nextGmailStatus('QUEUED', gmailSent())).toBe('SENT');
  });

  it('PENDING + sent → SENT (skip queued)', () => {
    expect(nextGmailStatus('PENDING', gmailSent())).toBe('SENT');
  });

  it('SENT + bounced → BOUNCED', () => {
    expect(nextGmailStatus('SENT', gmailBounced())).toBe('BOUNCED');
  });

  it('SENT + reply(gmail) → REPLIED', () => {
    expect(nextGmailStatus('SENT', reply('gmail'))).toBe('REPLIED');
  });
});

describe('nextGmailStatus — idempotency and passthroughs', () => {
  it('SENT + sent again → SENT (no-op)', () => {
    expect(nextGmailStatus('SENT', gmailSent())).toBe('SENT');
  });

  it('reply(linkedin) does not change gmail status', () => {
    expect(nextGmailStatus('SENT', reply('linkedin'))).toBe('SENT');
  });

  it('non-gmail events pass through', () => {
    expect(nextGmailStatus('SENT', connectSent())).toBe('SENT');
    expect(nextGmailStatus('PENDING', discovery())).toBe('PENDING');
  });
});

describe('nextGmailStatus — illegal transitions throw', () => {
  it('PENDING + bounced throws (nothing to bounce)', () => {
    expect(() => nextGmailStatus('PENDING', gmailBounced())).toThrow(
      /illegal transition/,
    );
  });

  it('PENDING + reply(gmail) throws (nothing to reply to)', () => {
    expect(() => nextGmailStatus('PENDING', reply('gmail'))).toThrow(
      /illegal transition/,
    );
  });

  it('QUEUED + bounced throws (not sent yet)', () => {
    expect(() => nextGmailStatus('QUEUED', gmailBounced())).toThrow(
      /illegal transition/,
    );
  });
});

describe('projectGmailStatus — full stream replays', () => {
  it('empty stream → PENDING', () => {
    expect(projectGmailStatus([])).toBe('PENDING');
  });

  it('happy path to REPLIED', () => {
    expect(
      projectGmailStatus([
        discovery(),
        gmailQueued(),
        gmailSent(),
        reply('gmail'),
      ]),
    ).toBe('REPLIED');
  });

  it('bounce after send → BOUNCED', () => {
    expect(projectGmailStatus([gmailSent(), gmailBounced()])).toBe('BOUNCED');
  });
});

// ─── canApply predicates ────────────────────────────────────────────────────

describe('canApplyLinkedinEvent', () => {
  it('true for a legal transition', () => {
    expect(canApplyLinkedinEvent('PENDING', connectDrafted())).toBe(true);
  });

  it('true for idempotent repeat', () => {
    expect(canApplyLinkedinEvent('CONNECT_SENT', connectSent())).toBe(true);
  });

  it('false for an illegal backward transition', () => {
    expect(canApplyLinkedinEvent('CONNECTED', connectDrafted())).toBe(false);
  });

  it('true for a non-affecting event', () => {
    expect(canApplyLinkedinEvent('PENDING', discovery())).toBe(true);
  });
});

describe('canApplyGmailEvent', () => {
  it('true for a legal transition', () => {
    expect(canApplyGmailEvent('PENDING', gmailSent())).toBe(true);
  });

  it('false for illegal (bounce before send)', () => {
    expect(canApplyGmailEvent('PENDING', gmailBounced())).toBe(false);
  });
});

// ─── exhaustive status × event coverage ─────────────────────────────────────

/**
 * Sanity check that nextLinkedinStatus never crashes with an unexpected
 * TypeError for any (status, event-type) pair. It either returns the current
 * status or throws a well-formed "illegal transition" error — never an
 * undefined access.
 */
describe('exhaustive coverage', () => {
  const linkedinStatuses: readonly LinkedinStatus[] = [
    'PENDING',
    'CONNECT_DRAFTED',
    'CONNECT_SENT',
    'CONNECTED',
    'DM_DRAFTED',
    'DM_SENT',
    'REPLIED',
    'DECLINED',
  ];
  const gmailStatuses: readonly GmailStatus[] = [
    'PENDING',
    'QUEUED',
    'SENT',
    'REPLIED',
    'BOUNCED',
    'FAILED',
  ];
  const allEvents: AppEvent[] = [
    discovery(),
    connectDrafted(),
    connectSent(),
    acceptance(),
    dmDrafted(),
    dmSent(),
    gmailQueued(),
    gmailSent(),
    gmailBounced(),
    reply('gmail'),
    reply('linkedin'),
  ];

  it('nextLinkedinStatus either returns a valid status or throws cleanly', () => {
    for (const s of linkedinStatuses) {
      for (const e of allEvents) {
        try {
          const r = nextLinkedinStatus(s, e);
          expect(linkedinStatuses).toContain(r);
        } catch (err) {
          expect(err).toBeInstanceOf(Error);
          expect((err as Error).message).toMatch(/illegal transition/);
        }
      }
    }
  });

  it('nextGmailStatus either returns a valid status or throws cleanly', () => {
    for (const s of gmailStatuses) {
      for (const e of allEvents) {
        try {
          const r = nextGmailStatus(s, e);
          expect(gmailStatuses).toContain(r);
        } catch (err) {
          expect(err).toBeInstanceOf(Error);
          expect((err as Error).message).toMatch(/illegal transition/);
        }
      }
    }
  });
});
