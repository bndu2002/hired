/**
 * Detection poller tests (tasks.md § 8.5) — in-memory deps, fake MCP.
 *
 * Covers: both gates, the acceptance pass (event + status + inline DM
 * draft), thread-id resolution from inbox refs, the reply pass (event with
 * snapshot + REPLIED), dual-signal idempotency, display-name resolution
 * fail-safe, checkpoint → breaker, MCP-unavailable quiet abort.
 */

import { describe, expect, it } from 'vitest';
import type { AppEvent, EventRow, LinkedinStatus } from '@hired/types';
import {
  LinkedInMcpPoller,
  rotateFromCursor,
  type PollerContact,
  type PollerDeps,
  type PollerMcp,
} from '../linkedinMcpPoller.js';
import { LinkedInMcpUnavailableError } from '../linkedinMcp.js';
import { SETTING_KEYS } from '../settingsSeeder.js';

// ─── fixture ────────────────────────────────────────────────────────────────

type FixtureContact = PollerContact & { linkedinStatus: LinkedinStatus };

interface FixtureOptions {
  contacts?: FixtureContact[];
  settings?: Record<string, string>;
  mcp?: Partial<PollerMcp> | null;
  /** Pre-existing event rows (e.g. a queue_skipped with via) for the
   *  reconciliation pass's origin/dedup lookups. */
  priorEvents?: EventRow[];
}

function makeFixture(options: FixtureOptions = {}) {
  const settings = new Map<string, string>(
    Object.entries({
      [SETTING_KEYS.linkedinAutomationEnabled]: 'true',
      [SETTING_KEYS.linkedinSendWindow]: '09:30-19:30',
      [SETTING_KEYS.linkedinSelfDisplayName]: 'Vandana Sharma',
      ...options.settings,
    }),
  );
  const contacts = new Map<number, FixtureContact>(
    (options.contacts ?? []).map((c) => [c.id, { ...c }]),
  );
  const events: Array<{ contactId: number; event: AppEvent }> = [];
  const drafts: number[] = [];
  const breakerReasons: string[] = [];
  const followupDetectRuns = { count: 0 };
  const classifyCalls: Array<{ contactId: number; text: string }> = [];

  const mcp: PollerMcp | null =
    options.mcp === null
      ? null
      : {
          getPersonProfile: async () => ({ sections: {} }),
          getMyProfile: async () => ({ sections: {} }),
          getInbox: async () => ({ sections: {} }),
          getConversation: async () => ({ sections: {} }),
          // Default: ledger unreadable → reconciliation falls back to the
          // per-profile acceptance pass, keeping pre-existing tests exact.
          getSentInvitations: async () => ({
            status: 'unrecognized_page',
            invitations: [],
          }),
          ...options.mcp,
        };

  const deps: PollerDeps = {
    getSetting: async (key) => settings.get(key) ?? null,
    setSetting: async (key, value) => {
      settings.set(key, value);
    },
    listByLinkedinStatus: async (status) =>
      [...contacts.values()]
        .filter((c) => c.linkedinStatus === status)
        .sort((a, b) => a.id - b.id),
    appendEvent: async (contactId, event) => {
      events.push({ contactId, event: event as AppEvent });
    },
    updateLinkedinStatus: async (contactId, status) => {
      const c = contacts.get(contactId);
      if (c) contacts.set(contactId, { ...c, linkedinStatus: status });
    },
    updateLinkedinThreadId: async (contactId, threadId) => {
      const c = contacts.get(contactId);
      if (c) contacts.set(contactId, { ...c, linkedinThreadId: threadId });
    },
    autoDraftDm: async (contactId) => {
      drafts.push(contactId);
      return null;
    },
    getMcp: () => mcp,
    tripBreaker: async (reason) => {
      settings.set(SETTING_KEYS.linkedinAutomationEnabled, 'false');
      breakerReasons.push(reason);
    },
    detectFollowups: async () => {
      followupDetectRuns.count += 1;
      return 0;
    },
    detectNudges: async () => 0,
    classifyReply: async (contactId, text) => {
      classifyCalls.push({ contactId, text });
      return 'classified';
    },
    backfillClassifications: async () => 0,
    sweepExpired: async () => ({ connectsExpired: 0, repliesExpired: 0 }),
    listEventsByContactsAndTypes: async (ids, types) => {
      const appended: EventRow[] = events.map((e, i) => ({
        id: 100_000 + i,
        contactId: e.contactId,
        eventType: e.event.type,
        payload: e.event.payload as Record<string, unknown>,
        createdAt: new Date(2026, 11, 3, 12, 0).toISOString(),
      }));
      return [...(options.priorEvents ?? []), ...appended].filter(
        (row) => ids.includes(row.contactId) && types.includes(row.eventType),
      );
    },
    now: () => new Date(2026, 11, 3, 12, 0), // Thu Dec 3 2026, noon — in window
    random: () => 0,
  };

  return {
    poller: new LinkedInMcpPoller(deps),
    settings,
    contacts,
    events,
    drafts,
    breakerReasons,
    followupDetectRuns,
    classifyCalls,
  };
}

function contact(
  id: number,
  status: LinkedinStatus,
  overrides: Partial<FixtureContact> = {},
): FixtureContact {
  return {
    id,
    runId: 1,
    name: 'Aviskha Kalita',
    linkedinUrl: 'https://www.linkedin.com/in/aviskha-kalita',
    linkedinStatus: status,
    linkedinThreadId: null,
    ...overrides,
  };
}

const ACCEPTED_PROFILE = {
  sections: { main_profile: 'Aviskha Kalita\n· 1st\nSenior Recruiter' },
};
const PENDING_PROFILE = {
  sections: { main_profile: 'Aviskha Kalita\n· 3rd\nPending, click to withdraw' },
};

// ─── rotation cursor (8.9 drill regression: starvation) ─────────────────────

describe('rotateFromCursor', () => {
  const items = [112, 114, 115, 116, 124].map((id) => ({ id }));

  it('null cursor → original order', () => {
    expect(rotateFromCursor(items, null).map((i) => i.id)).toEqual([
      112, 114, 115, 116, 124,
    ]);
  });

  it('resumes after the cursor and wraps', () => {
    expect(rotateFromCursor(items, 115).map((i) => i.id)).toEqual([
      116, 124, 112, 114, 115,
    ]);
  });

  it('cursor at/past the last id wraps to the start', () => {
    expect(rotateFromCursor(items, 124).map((i) => i.id)).toEqual([
      112, 114, 115, 116, 124,
    ]);
    expect(rotateFromCursor(items, 999).map((i) => i.id)).toEqual([
      112, 114, 115, 116, 124,
    ]);
  });

  it('every item gets a turn across budgeted cycles (the live starvation)', () => {
    // Budget of 3, 5 pending: cycle 1 checks 112/114/115; before the fix,
    // every later cycle re-checked the same three and 124 was never visited.
    let cursor: number | null = null;
    const seen = new Set<number>();
    for (let cycle = 0; cycle < 2; cycle++) {
      const batch = rotateFromCursor(items, cursor).slice(0, 3);
      for (const item of batch) seen.add(item.id);
      cursor = batch[batch.length - 1]?.id ?? cursor;
    }
    expect(seen.size).toBe(5);
  });
});

describe('poller — acceptance rotation across cycles', () => {
  it('a contact beyond the per-cycle budget is reached on a later cycle', async () => {
    const f = makeFixture({
      contacts: [112, 114, 115, 124].map((id) =>
        contact(id, 'CONNECT_SENT', {
          linkedinUrl: `https://www.linkedin.com/in/person-${id}`,
          name: `Person ${id}`,
        }),
      ),
      mcp: {
        getPersonProfile: async (u) =>
          u === 'person-124' ? ACCEPTED_PROFILE : PENDING_PROFILE,
      },
    });

    const first = await f.poller.runPollCycle();
    expect(first.acceptances).toBe(0); // budget spent on 112/114/115

    const second = await f.poller.runPollCycle();
    expect(second.acceptances).toBe(1); // rotation reaches 124
    expect(f.contacts.get(124)?.linkedinStatus).toBe('CONNECTED');
  });
});

// ─── gates ──────────────────────────────────────────────────────────────────

describe('poller — gates', () => {
  it('kill switch off → disabled, no MCP calls', async () => {
    let called = 0;
    const f = makeFixture({
      contacts: [contact(1, 'CONNECT_SENT')],
      settings: { [SETTING_KEYS.linkedinAutomationEnabled]: 'false' },
      mcp: {
        getPersonProfile: async () => {
          called += 1;
          return ACCEPTED_PROFILE;
        },
      },
    });

    expect((await f.poller.runPollCycle()).kind).toBe('disabled');
    expect(called).toBe(0);
  });

  it('outside the send window → outside_window', async () => {
    const f = makeFixture({
      settings: { [SETTING_KEYS.linkedinSendWindow]: '13:00-14:00' },
    });
    expect((await f.poller.runPollCycle()).kind).toBe('outside_window');
  });

  it('MCP not configured → disabled with reason', async () => {
    const f = makeFixture({ mcp: null });
    const r = await f.poller.runPollCycle();
    expect(r.kind).toBe('disabled');
    expect(r.reason).toMatch(/not configured/);
  });
});

// ─── acceptance pass ────────────────────────────────────────────────────────

describe('poller — acceptance pass', () => {
  it('1st-degree profile → acceptance event, CONNECTED, DM auto-draft', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'CONNECT_SENT')],
      mcp: { getPersonProfile: async () => ACCEPTED_PROFILE },
    });

    const r = await f.poller.runPollCycle();

    expect(r.kind).toBe('completed');
    expect(r.acceptances).toBe(1);
    expect(f.contacts.get(1)?.linkedinStatus).toBe('CONNECTED');
    expect(f.events).toHaveLength(1);
    expect(f.events[0]?.event).toEqual({
      type: 'linkedin_acceptance_detected',
      payload: { via: 'linkedin_mcp', mcpStatus: 'profile_1st_degree' },
    });
    expect(f.drafts).toEqual([1]);
  });

  it('still pending → no events, status unchanged', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'CONNECT_SENT')],
      mcp: { getPersonProfile: async () => PENDING_PROFILE },
    });

    const r = await f.poller.runPollCycle();

    expect(r.acceptances).toBe(0);
    expect(f.events).toHaveLength(0);
    expect(f.contacts.get(1)?.linkedinStatus).toBe('CONNECT_SENT');
  });

  it('caps profile checks per cycle (pacing)', async () => {
    const usernames: string[] = [];
    const f = makeFixture({
      contacts: [1, 2, 3, 4, 5].map((id) =>
        contact(id, 'CONNECT_SENT', {
          linkedinUrl: `https://www.linkedin.com/in/person-${id}`,
          name: `Person ${id}`,
        }),
      ),
      mcp: {
        getPersonProfile: async (u) => {
          usernames.push(u);
          return PENDING_PROFILE;
        },
      },
    });

    await f.poller.runPollCycle();

    expect(usernames).toEqual(['person-1', 'person-2', 'person-3']);
  });

  it('contact without a usable username is skipped without an MCP call', async () => {
    let called = 0;
    const f = makeFixture({
      contacts: [contact(1, 'CONNECT_SENT', { linkedinUrl: null })],
      mcp: {
        getPersonProfile: async () => {
          called += 1;
          return ACCEPTED_PROFILE;
        },
      },
    });

    const r = await f.poller.runPollCycle();

    expect(r.kind).toBe('completed');
    expect(called).toBe(0);
  });

  it('retriable profile-read failure → logged, cycle continues', async () => {
    const f = makeFixture({
      contacts: [
        contact(1, 'CONNECT_SENT', {
          linkedinUrl: 'https://www.linkedin.com/in/a1',
          name: 'A One',
        }),
        contact(2, 'CONNECT_SENT', {
          linkedinUrl: 'https://www.linkedin.com/in/a2',
          name: 'A Two',
        }),
      ],
      mcp: {
        getPersonProfile: async (u) => {
          if (u === 'a1') throw new Error('timeout waiting for selector');
          return ACCEPTED_PROFILE;
        },
      },
    });

    const r = await f.poller.runPollCycle();

    expect(r.kind).toBe('completed');
    expect(r.acceptances).toBe(1);
    expect(f.contacts.get(2)?.linkedinStatus).toBe('CONNECTED');
  });
});

// ─── thread-id + reply passes ───────────────────────────────────────────────

const INBOX_WITH_THREAD = {
  sections: { inbox: 'Aviskha Kalita · you: hi' },
  references: {
    inbox: [
      {
        kind: 'conversation',
        url: '/messaging/thread/2-abc==/',
        text: 'Aviskha Kalita',
      },
    ],
  },
};

const CONV_WITH_REPLY = {
  sections: {
    conversation:
      'Vandana Sharma\nHi Aviskha, keen on the role...\nAviskha Kalita\nSure, I will refer you!',
  },
};

const CONV_NO_REPLY = {
  sections: { conversation: 'Vandana Sharma\nHi Aviskha, keen on the role...' },
};

describe('poller — thread ids + replies', () => {
  it('resolves thread id from inbox, reads conversation, records the reply', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'DM_SENT')],
      mcp: {
        getInbox: async () => INBOX_WITH_THREAD,
        getConversation: async () => CONV_WITH_REPLY,
      },
    });

    const r = await f.poller.runPollCycle();

    expect(r.kind).toBe('completed');
    expect(r.threadIdsResolved).toBe(1);
    expect(r.replies).toBe(1);
    expect(f.contacts.get(1)?.linkedinThreadId).toBe('2-abc==');
    expect(f.contacts.get(1)?.linkedinStatus).toBe('REPLIED');
    expect(f.events).toHaveLength(1);
    const event = f.events[0]?.event;
    expect(event?.type).toBe('reply_received');
    if (event?.type === 'reply_received') {
      expect(event.payload.channel).toBe('linkedin');
      expect(event.payload.via).toBe('mcp_inbox');
      expect(event.payload.threadId).toBe('2-abc==');
      expect(event.payload.snippet).toBe('Sure, I will refer you!');
      expect(event.payload.threadSnapshot).toContain('Sure, I will refer you!');
    }
  });

  it('a detected reply is classified inline with its snippet (Phase 6)', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'DM_SENT', { linkedinThreadId: '2-abc==' })],
      mcp: { getConversation: async () => CONV_WITH_REPLY },
    });

    await f.poller.runPollCycle();

    expect(f.classifyCalls).toEqual([
      { contactId: 1, text: 'Sure, I will refer you!' },
    ]);
  });

  it('known thread id → no inbox call, straight to the conversation', async () => {
    let inboxCalls = 0;
    const f = makeFixture({
      contacts: [contact(1, 'DM_SENT', { linkedinThreadId: '2-known==' })],
      mcp: {
        getInbox: async () => {
          inboxCalls += 1;
          return INBOX_WITH_THREAD;
        },
        getConversation: async () => CONV_NO_REPLY,
      },
    });

    const r = await f.poller.runPollCycle();

    expect(inboxCalls).toBe(0);
    expect(r.replies).toBe(0);
    expect(f.contacts.get(1)?.linkedinStatus).toBe('DM_SENT');
  });

  it('no inbound message yet → no event, stays DM_SENT', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'DM_SENT', { linkedinThreadId: '2-abc==' })],
      mcp: { getConversation: async () => CONV_NO_REPLY },
    });

    const r = await f.poller.runPollCycle();

    expect(r.replies).toBe(0);
    expect(f.events).toHaveLength(0);
  });

  it('unresolved self display name → resolves it via get_my_profile and stores it', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'DM_SENT', { linkedinThreadId: '2-abc==' })],
      settings: { [SETTING_KEYS.linkedinSelfDisplayName]: '' },
      mcp: {
        getMyProfile: async () => ({
          sections: { main_profile: 'Vandana Sharma\nFull Stack Developer' },
        }),
        getConversation: async () => CONV_WITH_REPLY,
      },
    });

    const r = await f.poller.runPollCycle();

    expect(f.settings.get(SETTING_KEYS.linkedinSelfDisplayName)).toBe(
      'Vandana Sharma',
    );
    expect(r.replies).toBe(1);
  });

  it('display name unresolvable → reply pass skipped (fail-safe, no misattribution)', async () => {
    let convCalls = 0;
    const f = makeFixture({
      contacts: [contact(1, 'DM_SENT', { linkedinThreadId: '2-abc==' })],
      settings: { [SETTING_KEYS.linkedinSelfDisplayName]: '' },
      mcp: {
        getMyProfile: async () => ({ sections: {} }),
        getConversation: async () => {
          convCalls += 1;
          return CONV_WITH_REPLY;
        },
      },
    });

    const r = await f.poller.runPollCycle();

    expect(r.kind).toBe('completed');
    expect(r.replies).toBe(0);
    expect(convCalls).toBe(0);
    expect(f.events).toHaveLength(0);
  });

  it('inbox row with a different participant does not match the contact', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'DM_SENT', { name: 'Someone Else' })],
      mcp: { getInbox: async () => INBOX_WITH_THREAD },
    });

    const r = await f.poller.runPollCycle();

    expect(r.threadIdsResolved).toBe(0);
    expect(f.contacts.get(1)?.linkedinThreadId).toBeNull();
  });
});

// ─── failure modes ──────────────────────────────────────────────────────────

describe('poller — failure modes', () => {
  it('checkpoint-class failure trips the breaker and aborts the cycle', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'CONNECT_SENT'), contact(2, 'DM_SENT')],
      mcp: {
        getPersonProfile: async () => {
          throw new Error('security check required — please verify');
        },
      },
    });

    const r = await f.poller.runPollCycle();

    expect(r.kind).toBe('breaker_tripped');
    expect(f.breakerReasons).toHaveLength(1);
    expect(f.breakerReasons[0]).toMatch(/checkpoint/);
    expect(f.settings.get(SETTING_KEYS.linkedinAutomationEnabled)).toBe('false');
    expect(f.events).toHaveLength(0);
  });

  it('MCP unavailable → quiet abort, no breaker', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'CONNECT_SENT')],
      mcp: {
        getPersonProfile: async () => {
          throw new LinkedInMcpUnavailableError(Date.now() + 60_000);
        },
      },
    });

    const r = await f.poller.runPollCycle();

    expect(r.kind).toBe('mcp_unavailable');
    expect(f.breakerReasons).toHaveLength(0);
  });

  it('duplicate signal (contact already REPLIED) appends nothing', async () => {
    // The Gmail path won the race: contact already REPLIED. The poller only
    // lists DM_SENT, so the contact simply never enters the reply pass.
    const f = makeFixture({
      contacts: [contact(1, 'REPLIED', { linkedinThreadId: '2-abc==' })],
      mcp: { getConversation: async () => CONV_WITH_REPLY },
    });

    const r = await f.poller.runPollCycle();

    expect(r.replies).toBe(0);
    expect(f.events).toHaveLength(0);
  });
});

// ─── pass R: sent-ledger reconciliation (Dec 20 2026) ───────────────────────

function ledgerEntry(name: string, slug: string | null) {
  return {
    name,
    profile_path: slug ? `/in/${slug}/` : null,
    withdraw_label: `Withdraw invitation sent to ${name}`,
  };
}

function priorEvent(
  id: number,
  contactId: number,
  eventType: string,
  payload: Record<string, unknown>,
  createdAt: string,
) {
  return { id, contactId, eventType, payload, createdAt } as never;
}

describe('poller — sent-ledger reconciliation', () => {
  it('ledger confirms every pending contact → zero profile visits, pass A skipped', async () => {
    let profileReads = 0;
    const f = makeFixture({
      contacts: [
        contact(1, 'CONNECT_SENT'),
        contact(2, 'CONNECT_SENT', {
          name: 'Person Two',
          linkedinUrl: 'https://www.linkedin.com/in/person-two',
        }),
      ],
      mcp: {
        getSentInvitations: async () => ({
          status: 'ok',
          invitations: [
            ledgerEntry('Aviskha Kalita', 'aviskha-kalita'),
            ledgerEntry('Person Two', 'person-two'),
          ],
          advertised_count: 2,
        }),
        getPersonProfile: async () => {
          profileReads += 1;
          return ACCEPTED_PROFILE;
        },
      },
    });

    const r = await f.poller.runPollCycle();

    expect(r.kind).toBe('completed');
    expect(r.ledgerUsed).toBe(true);
    expect(r.acceptances).toBe(0);
    expect(profileReads).toBe(0); // the whole book verified in ONE page read
    expect(f.events).toHaveLength(0);
  });

  it('ledger-absent contact whose profile is 1st-degree → acceptance via sent_reconciliation', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'CONNECT_SENT')],
      mcp: {
        getSentInvitations: async () => ({
          status: 'ok',
          invitations: [ledgerEntry('Someone Else', 'someone-else')],
          advertised_count: 1,
        }),
        getPersonProfile: async () => ACCEPTED_PROFILE,
      },
    });

    const r = await f.poller.runPollCycle();

    expect(r.acceptances).toBe(1);
    expect(f.contacts.get(1)?.linkedinStatus).toBe('CONNECTED');
    expect(f.events[0]?.event).toMatchObject({
      type: 'linkedin_acceptance_detected',
      payload: { via: 'sent_reconciliation' },
    });
    expect(f.drafts).toEqual([1]); // inline DM auto-draft fired
  });

  it('ledger-absent contact NOT 1st-degree → linkedin_send_unverified, status unchanged', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'CONNECT_SENT')],
      mcp: {
        getSentInvitations: async () => ({
          status: 'empty',
          invitations: [],
        }),
        getPersonProfile: async () => PENDING_PROFILE,
      },
    });

    const r = await f.poller.runPollCycle();

    expect(r.unverifiedFlagged).toBe(1);
    expect(f.contacts.get(1)?.linkedinStatus).toBe('CONNECT_SENT');
    expect(f.events[0]?.event).toMatchObject({
      type: 'linkedin_send_unverified',
      payload: { reason: 'missing_from_sent_ledger' },
    });
  });

  it('a flag within the last 24h is not re-appended', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'CONNECT_SENT')],
      priorEvents: [
        priorEvent(
          1,
          1,
          'linkedin_send_unverified',
          { via: 'sent_reconciliation', reason: 'missing_from_sent_ledger' },
          new Date(2026, 11, 3, 11, 0).toISOString(), // 1h before now()
        ),
      ],
      mcp: {
        getSentInvitations: async () => ({ status: 'empty', invitations: [] }),
        getPersonProfile: async () => PENDING_PROFILE,
      },
    });

    const r = await f.poller.runPollCycle();

    expect(r.unverifiedFlagged).toBe(0);
    expect(f.events).toHaveLength(0);
  });

  it('incomplete ledger (fewer cards than advertised) → absence inference skipped', async () => {
    let profileReads = 0;
    const f = makeFixture({
      contacts: [contact(1, 'CONNECT_SENT')],
      mcp: {
        getSentInvitations: async () => ({
          status: 'ok',
          invitations: [ledgerEntry('Someone Else', 'someone-else')],
          advertised_count: 5, // only 1 of 5 parsed — can't trust absence
        }),
        getPersonProfile: async () => {
          profileReads += 1;
          return ACCEPTED_PROFILE;
        },
      },
    });

    const r = await f.poller.runPollCycle();

    expect(r.ledgerUsed).toBe(true);
    expect(profileReads).toBe(0);
    expect(f.events).toHaveLength(0);
  });

  it('unrecognized ledger page → fail closed, pass A fallback still detects', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'CONNECT_SENT')],
      mcp: {
        getSentInvitations: async () => ({
          status: 'unrecognized_page',
          invitations: [],
        }),
        getPersonProfile: async () => ACCEPTED_PROFILE,
      },
    });

    const r = await f.poller.runPollCycle();

    expect(r.ledgerUsed).toBe(false);
    expect(r.acceptances).toBe(1); // via pass A's rotation
    expect(f.events[0]?.event).toMatchObject({
      type: 'linkedin_acceptance_detected',
      payload: { via: 'linkedin_mcp' },
    });
  });

  it('automation-skipped contact present in the ledger → corrected to CONNECT_SENT', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'SKIPPED')],
      priorEvents: [
        priorEvent(
          1,
          1,
          'queue_skipped',
          { kind: 'connect', reason: 'connect_unavailable', via: 'linkedin_mcp' },
          new Date(2026, 11, 1).toISOString(),
        ),
      ],
      mcp: {
        getSentInvitations: async () => ({
          status: 'ok',
          invitations: [ledgerEntry('Aviskha Kalita', 'aviskha-kalita')],
          advertised_count: 1,
        }),
      },
    });

    const r = await f.poller.runPollCycle();

    expect(r.skipsCorrected).toBe(1);
    expect(f.contacts.get(1)?.linkedinStatus).toBe('CONNECT_SENT');
    expect(f.events[0]?.event).toMatchObject({
      type: 'linkedin_connect_sent',
      payload: { via: 'sent_reconciliation', mcpStatus: 'ledger_present' },
    });
  });

  it('user-dismissed contact present in the ledger → left dismissed', async () => {
    const f = makeFixture({
      contacts: [contact(1, 'SKIPPED')],
      priorEvents: [
        priorEvent(
          1,
          1,
          'queue_skipped',
          { kind: 'dm' }, // no via — the user clicked Skip themselves
          new Date(2026, 11, 1).toISOString(),
        ),
      ],
      mcp: {
        getSentInvitations: async () => ({
          status: 'ok',
          invitations: [ledgerEntry('Aviskha Kalita', 'aviskha-kalita')],
          advertised_count: 1,
        }),
      },
    });

    const r = await f.poller.runPollCycle();

    expect(r.skipsCorrected).toBe(0);
    expect(f.contacts.get(1)?.linkedinStatus).toBe('SKIPPED');
    expect(f.events).toHaveLength(0);
  });

  it('name-only ledger entry (no profile link) still confirms the contact', async () => {
    let profileReads = 0;
    const f = makeFixture({
      contacts: [contact(1, 'CONNECT_SENT')],
      mcp: {
        getSentInvitations: async () => ({
          status: 'ok',
          invitations: [ledgerEntry('Aviskha Kalita', null)],
          advertised_count: 1,
        }),
        getPersonProfile: async () => {
          profileReads += 1;
          return PENDING_PROFILE;
        },
      },
    });

    const r = await f.poller.runPollCycle();

    expect(profileReads).toBe(0);
    expect(r.unverifiedFlagged).toBe(0);
    expect(f.events).toHaveLength(0);
  });
});

// ─── pass W: watched-thread refresh (Dec 25 2026) ────────────────────────────

describe('poller — watched-thread refresh', () => {
  const OLD_SNAPSHOT =
    'Vandana Sharma\nHi Aviskha, keen on the role...\nAviskha Kalita\nSure, I will refer you!';
  const NEW_INBOUND_CONV = {
    sections: {
      conversation:
        OLD_SNAPSHOT + '\nAviskha Kalita\nI spoke to the team, send your resume!',
    },
  };
  const OWN_MESSAGE_CONV = {
    sections: {
      conversation: OLD_SNAPSHOT + '\nVandana Sharma\nThank you so much!',
    },
  };

  function repliedFixture(options: {
    conv: unknown;
    priorEvents?: EventRow[];
    convCalls?: { count: number };
  }) {
    const convCalls = options.convCalls ?? { count: 0 };
    return makeFixture({
      contacts: [
        contact(1, 'REPLIED', { linkedinThreadId: '2-watch==' }),
      ],
      priorEvents: options.priorEvents ?? [
        {
          id: 1,
          contactId: 1,
          eventType: 'reply_received',
          payload: {
            channel: 'linkedin',
            snippet: 'Sure, I will refer you!',
            threadSnapshot: OLD_SNAPSHOT,
            threadId: '2-watch==',
          },
          createdAt: new Date(2026, 11, 2, 12, 0).toISOString(), // 1 day ago
        } as EventRow,
      ],
      mcp: {
        getConversation: async () => {
          convCalls.count += 1;
          return options.conv;
        },
      },
    });
  }

  it('new inbound message → fresh reply_received via mcp_watch + classification', async () => {
    const f = repliedFixture({ conv: NEW_INBOUND_CONV });

    const r = await f.poller.runPollCycle();

    expect(r.watchRefreshed).toBe(1);
    const appended = f.events.find((e) => e.event.type === 'reply_received');
    expect(appended?.event).toMatchObject({
      type: 'reply_received',
      payload: {
        via: 'mcp_watch',
        snippet: 'I spoke to the team, send your resume!',
      },
    });
    expect(f.classifyCalls).toEqual([
      { contactId: 1, text: 'I spoke to the team, send your resume!' },
    ]);
    // Status untouched — REPLIED + reply is idempotent.
    expect(f.contacts.get(1)?.linkedinStatus).toBe('REPLIED');
  });

  it('only OUR side changed → thread_snapshot_updated, no reply event', async () => {
    const f = repliedFixture({ conv: OWN_MESSAGE_CONV });

    const r = await f.poller.runPollCycle();

    expect(r.watchRefreshed).toBe(1);
    expect(f.events.filter((e) => e.event.type === 'reply_received')).toHaveLength(0);
    const snap = f.events.find((e) => e.event.type === 'thread_snapshot_updated');
    expect(snap?.event.payload).toMatchObject({ threadId: '2-watch==' });
    expect(f.classifyCalls).toHaveLength(0);
  });

  it('unchanged thread → nothing appended', async () => {
    const f = repliedFixture({
      conv: { sections: { conversation: OLD_SNAPSHOT } },
    });

    const r = await f.poller.runPollCycle();

    expect(r.watchRefreshed).toBe(0);
    expect(f.events).toHaveLength(0);
  });

  it('negative-classified thread is not watched → no conversation read', async () => {
    const convCalls = { count: 0 };
    const f = repliedFixture({
      conv: NEW_INBOUND_CONV,
      convCalls,
      priorEvents: [
        {
          id: 1,
          contactId: 1,
          eventType: 'reply_received',
          payload: { channel: 'linkedin', snippet: 'no thanks', threadSnapshot: OLD_SNAPSHOT },
          createdAt: new Date(2026, 11, 2, 12, 0).toISOString(),
        } as EventRow,
        {
          id: 2,
          contactId: 1,
          eventType: 'reply_classified',
          payload: { sentiment: 'NEGATIVE', intent: 'declined' },
          createdAt: new Date(2026, 11, 2, 12, 1).toISOString(),
        } as EventRow,
      ],
    });

    const r = await f.poller.runPollCycle();

    expect(r.watchRefreshed).toBe(0);
    expect(convCalls.count).toBe(0);
    expect(f.events).toHaveLength(0);
  });
});
