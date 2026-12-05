/**
 * Connect automation provider tests (tasks.md § 8.4).
 *
 * In-memory fixture: contacts in a Map, appended events collected per
 * contact, a programmable fake `connectWithPerson`. Covers the full
 * result→event mapping table, the no-username auto-skip, bare-connect
 * invariants and idempotent re-runs.
 */

import { describe, expect, it } from 'vitest';
import type { AppEvent, LinkedinStatus } from '@hired/types';
import {
  createConnectActionProvider,
  type ConnectCandidate,
  type ConnectProviderDeps,
} from '../connectAutomation.js';
import type { ConnectResult } from '../linkedinMcp.js';

// ─── fixture ────────────────────────────────────────────────────────────────

interface FixtureContact {
  id: number;
  linkedinUrl: string | null;
  linkedinStatus: LinkedinStatus;
}

interface Fixture {
  readonly deps: ConnectProviderDeps;
  readonly contacts: Map<number, FixtureContact>;
  readonly events: Array<{ contactId: number; event: AppEvent }>;
  readonly mcpCalls: string[];
  reconcileCalls: number;
}

function makeFixture(
  contacts: FixtureContact[],
  mcpResult: ConnectResult | ((username: string) => ConnectResult),
): Fixture {
  const store = new Map(contacts.map((c) => [c.id, { ...c }]));
  const events: Array<{ contactId: number; event: AppEvent }> = [];
  const mcpCalls: string[] = [];

  const fixture: Fixture = {
    contacts: store,
    events,
    mcpCalls,
    reconcileCalls: 0,
    deps: {
      listConnectDrafted: async () =>
        [...store.values()]
          .filter((c) => c.linkedinStatus === 'CONNECT_DRAFTED')
          .sort((a, b) => a.id - b.id) as ConnectCandidate[],
      getContact: async (id) => store.get(id) ?? null,
      appendEvent: async (contactId, event) => {
        events.push({ contactId, event });
      },
      updateLinkedinStatus: async (contactId, status) => {
        const c = store.get(contactId);
        if (c) c.linkedinStatus = status;
      },
      connectWithPerson: async (username) => {
        mcpCalls.push(username);
        return typeof mcpResult === 'function' ? mcpResult(username) : mcpResult;
      },
      reconcileDmDrafts: async () => {
        fixture.reconcileCalls += 1;
      },
    },
  };
  return fixture;
}

function drafted(id: number, url: string | null): FixtureContact {
  return { id, linkedinUrl: url, linkedinStatus: 'CONNECT_DRAFTED' };
}

const URL_A = 'https://www.linkedin.com/in/asha-verma-123';

// ─── nextDue ────────────────────────────────────────────────────────────────

describe('connect provider — nextDue', () => {
  it('returns null when nothing is in CONNECT_DRAFTED', async () => {
    const f = makeFixture(
      [{ id: 1, linkedinUrl: URL_A, linkedinStatus: 'CONNECT_SENT' }],
      { status: 'connected' },
    );
    const provider = createConnectActionProvider(f.deps);

    expect(await provider.nextDue()).toBeNull();
    expect(f.mcpCalls).toEqual([]);
  });

  it('picks the first candidate in the given order and extracts the username', async () => {
    const f = makeFixture(
      [drafted(7, URL_A), drafted(9, 'https://in.linkedin.com/in/second')],
      { status: 'connected' },
    );
    const provider = createConnectActionProvider(f.deps);

    const action = await provider.nextDue();

    expect(action).not.toBeNull();
    expect(action?.kind).toBe('connect');
    expect(action?.contactId).toBe(7);

    await action?.execute();
    // Username, lowercase, no note — the deps signature can't carry one.
    expect(f.mcpCalls).toEqual(['asha-verma-123']);
  });

  it('auto-skips candidates without a usable username, then returns the next viable one', async () => {
    const f = makeFixture(
      [
        drafted(1, null),
        drafted(2, 'https://www.linkedin.com/company/not-a-person'),
        drafted(3, URL_A),
      ],
      { status: 'connected' },
    );
    const provider = createConnectActionProvider(f.deps);

    const action = await provider.nextDue();

    expect(action?.contactId).toBe(3);
    // Both broken rows were skipped with an audited reason.
    expect(f.contacts.get(1)?.linkedinStatus).toBe('SKIPPED');
    expect(f.contacts.get(2)?.linkedinStatus).toBe('SKIPPED');
    expect(f.events).toHaveLength(2);
    for (const { event } of f.events) {
      expect(event.type).toBe('queue_skipped');
      if (event.type === 'queue_skipped') {
        expect(event.payload.kind).toBe('connect');
        expect(event.payload.via).toBe('linkedin_mcp');
        expect(event.payload.reason).toMatch(/no usable LinkedIn username/);
      }
    }
    expect(f.mcpCalls).toEqual([]); // skipping never touches LinkedIn
  });
});

// ─── execute: result → event mapping ────────────────────────────────────────

describe('connect provider — execute result mapping', () => {
  it("'connected' → linkedin_connect_sent {via, mcpStatus} + CONNECT_SENT", async () => {
    const f = makeFixture([drafted(1, URL_A)], {
      status: 'connected',
      message: 'invitation submitted',
    });
    const provider = createConnectActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('ok');
    expect(f.contacts.get(1)?.linkedinStatus).toBe('CONNECT_SENT');
    expect(f.events).toHaveLength(1);
    expect(f.events[0]?.event).toEqual({
      type: 'linkedin_connect_sent',
      payload: { via: 'linkedin_mcp', mcpStatus: 'connected' },
    });
  });

  it("'pending' (invite already outstanding) → connect_sent recorded, already_done", async () => {
    const f = makeFixture([drafted(1, URL_A)], { status: 'pending' });
    const provider = createConnectActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('already_done');
    expect(f.contacts.get(1)?.linkedinStatus).toBe('CONNECT_SENT');
    expect(f.events).toHaveLength(1);
    expect(f.events[0]?.event.payload).toMatchObject({ mcpStatus: 'pending' });
  });

  it.each(['already_connected', 'accepted'] as const)(
    "'%s' → sent + acceptance synthesized, CONNECTED, DM reconcile kicked",
    async (status) => {
      const f = makeFixture([drafted(1, URL_A)], { status });
      const provider = createConnectActionProvider(f.deps);

      const outcome = await (await provider.nextDue())?.execute();

      expect(outcome?.outcome).toBe('already_done');
      expect(f.contacts.get(1)?.linkedinStatus).toBe('CONNECTED');
      // The log must read: sent → accepted (drafted was already there).
      expect(f.events.map((e) => e.event.type)).toEqual([
        'linkedin_connect_sent',
        'linkedin_acceptance_detected',
      ]);
      expect(f.events[1]?.event.payload).toEqual({
        via: 'linkedin_mcp',
        mcpStatus: status,
      });
      expect(f.reconcileCalls).toBe(1);
    },
  );

  it.each(['follow_only', 'connect_unavailable', 'unavailable'] as const)(
    "'%s' → queue_skipped {kind:connect, reason} + SKIPPED",
    async (status) => {
      const f = makeFixture([drafted(1, URL_A)], {
        status,
        message: `profile is ${status}`,
      });
      const provider = createConnectActionProvider(f.deps);

      const outcome = await (await provider.nextDue())?.execute();

      expect(outcome?.outcome).toBe('skipped_permanent');
      expect(f.contacts.get(1)?.linkedinStatus).toBe('SKIPPED');
      expect(f.events).toHaveLength(1);
      expect(f.events[0]?.event).toEqual({
        type: 'queue_skipped',
        payload: {
          kind: 'connect',
          reason: `profile is ${status}`,
          via: 'linkedin_mcp',
        },
      });
    },
  );

  it("'send_failed' → checkpoint, NO events, status unchanged (breaker's call)", async () => {
    const f = makeFixture([drafted(1, URL_A)], { status: 'send_failed' });
    const provider = createConnectActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('checkpoint');
    expect(f.events).toHaveLength(0);
    expect(f.contacts.get(1)?.linkedinStatus).toBe('CONNECT_DRAFTED');
  });

  it("'outcome_unknown' → outcome_unknown, NO events, status unchanged", async () => {
    const f = makeFixture([drafted(1, URL_A)], {
      status: 'outcome_unknown',
      retry_safe: false,
    });
    const provider = createConnectActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('outcome_unknown');
    expect(f.events).toHaveLength(0);
    expect(f.contacts.get(1)?.linkedinStatus).toBe('CONNECT_DRAFTED');
  });

  it('unrecognized status → retriable, NO events, contact stays due', async () => {
    const f = makeFixture([drafted(1, URL_A)], { status: 'mystery_v5_status' });
    const provider = createConnectActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('retriable');
    expect(f.events).toHaveLength(0);
    expect(f.contacts.get(1)?.linkedinStatus).toBe('CONNECT_DRAFTED');
    // Still due on the next tick.
    expect((await provider.nextDue())?.contactId).toBe(1);
  });
});

// ─── idempotency / races ────────────────────────────────────────────────────

describe('connect provider — idempotent re-runs', () => {
  it('execute no-ops without an MCP call when the contact advanced meanwhile', async () => {
    const f = makeFixture([drafted(1, URL_A)], { status: 'connected' });
    const provider = createConnectActionProvider(f.deps);
    const action = await provider.nextDue();

    // Race: acceptance email lands between nextDue and execute.
    f.contacts.get(1)!.linkedinStatus = 'CONNECTED';

    const outcome = await action?.execute();

    expect(outcome?.outcome).toBe('already_done');
    expect(f.mcpCalls).toEqual([]);
    expect(f.events).toHaveLength(0);
  });

  it('after a successful send the contact is no longer due', async () => {
    const f = makeFixture([drafted(1, URL_A)], { status: 'connected' });
    const provider = createConnectActionProvider(f.deps);

    await (await provider.nextDue())?.execute();

    expect(await provider.nextDue()).toBeNull();
    expect(f.mcpCalls).toEqual(['asha-verma-123']); // exactly one LinkedIn touch
  });

  it('contact advanced DURING the MCP call → no duplicate event (8.9 drill regression)', async () => {
    // Reproduces events 369/370 from the live drill: tick A sends the
    // invite and writes connect_sent while tick B's MCP call is still in
    // flight; B's result ('pending') must then apply against the FRESH
    // status, not B's stale pre-call read.
    const f = makeFixture([drafted(1, URL_A)], { status: 'pending' });
    const provider = createConnectActionProvider({
      ...f.deps,
      connectWithPerson: async () => {
        // Tick A lands its write while our call is on the wire.
        f.contacts.get(1)!.linkedinStatus = 'CONNECT_SENT';
        f.events.push({
          contactId: 1,
          event: {
            type: 'linkedin_connect_sent',
            payload: { via: 'linkedin_mcp', mcpStatus: 'connected' },
          },
        });
        return { status: 'pending' };
      },
    });

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('already_done');
    // Exactly ONE connect_sent in the log — tick A's. No duplicate.
    expect(
      f.events.filter((e) => e.event.type === 'linkedin_connect_sent'),
    ).toHaveLength(1);
    expect(f.contacts.get(1)?.linkedinStatus).toBe('CONNECT_SENT');
  });

  it('acceptance raced in during the call → no illegal-transition throw', async () => {
    const f = makeFixture([drafted(1, URL_A)], { status: 'connected' });
    const provider = createConnectActionProvider({
      ...f.deps,
      connectWithPerson: async () => {
        f.contacts.get(1)!.linkedinStatus = 'CONNECTED'; // gmail poller won
        return { status: 'connected' };
      },
    });

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('ok');
    expect(f.events).toHaveLength(0); // nothing applicable from CONNECTED
    expect(f.contacts.get(1)?.linkedinStatus).toBe('CONNECTED');
  });

  it('MCP errors propagate to the scheduler (which classifies them)', async () => {
    const f = makeFixture([drafted(1, URL_A)], () => {
      throw new Error('session expired — please verify');
    });
    const provider = createConnectActionProvider(f.deps);

    await expect((await provider.nextDue())?.execute()).rejects.toThrow(
      /session expired/,
    );
    expect(f.events).toHaveLength(0);
    expect(f.contacts.get(1)?.linkedinStatus).toBe('CONNECT_DRAFTED');
  });
});
