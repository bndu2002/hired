/**
 * Follow-up send provider tests (tasks.md § 8.7, send side). The key
 * invariants: only lifecycle='approved' contacts send, the approved text
 * goes out verbatim, the thread path is preferred, and nothing ever sends
 * twice.
 */

import { describe, expect, it } from 'vitest';
import type { AppEvent, LinkedinStatus } from '@hired/types';
import {
  createFollowupActionProvider,
  type FollowupCandidate,
  type FollowupProviderDeps,
} from '../followupAutomation.js';
import type { FollowupLifecycle } from '../followups.js';
import type { MessageResult } from '../linkedinMcp.js';

// ─── fixture ────────────────────────────────────────────────────────────────

type FixtureContact = FollowupCandidate & { linkedinStatus: LinkedinStatus };

function makeFixture(
  contacts: FixtureContact[],
  lifecycles: Record<number, FollowupLifecycle>,
  mcpResult: MessageResult,
) {
  const store = new Map(contacts.map((c) => [c.id, { ...c }]));
  const lifecycleMap = new Map<number, FollowupLifecycle>(
    Object.entries(lifecycles).map(([id, l]) => [Number(id), l]),
  );
  const events: Array<{ contactId: number; event: AppEvent }> = [];
  const replyCalls: Array<{ threadId: string; message: string }> = [];
  const sendCalls: Array<{ username: string; message: string }> = [];
  const threadIds = new Map<number, string>();

  const deps: FollowupProviderDeps = {
    listDmSent: async () =>
      [...store.values()]
        .filter((c) => c.linkedinStatus === 'DM_SENT')
        .sort((a, b) => a.id - b.id),
    getContact: async (id) => store.get(id) ?? null,
    getLifecycles: async (ids) => {
      const out = new Map<number, FollowupLifecycle>();
      for (const id of ids) {
        out.set(
          id,
          lifecycleMap.get(id) ?? { state: 'none', lastDmSentAt: null, roundsSent: 0, lastFollowupSentAt: null },
        );
      }
      return out;
    },
    appendEvent: async (contactId, event) => {
      events.push({ contactId, event });
      // Mirror reality: a followup_sent / skip ends the lifecycle.
      if (event.type === 'followup_sent') {
        lifecycleMap.set(contactId, { state: 'exhausted' });
      }
      if (
        event.type === 'queue_skipped' &&
        event.payload.kind === 'followup'
      ) {
        lifecycleMap.set(contactId, { state: 'dismissed' });
      }
    },
    updateLinkedinThreadId: async (contactId, threadId) => {
      threadIds.set(contactId, threadId);
    },
    replyToConversation: async (threadId, message) => {
      replyCalls.push({ threadId, message });
      return mcpResult;
    },
    sendMessage: async (username, message) => {
      sendCalls.push({ username, message });
      return mcpResult;
    },
  };

  return { deps, store, lifecycleMap, events, replyCalls, sendCalls, threadIds };
}

function dmSent(
  id: number,
  overrides: Partial<FixtureContact> = {},
): FixtureContact {
  return {
    id,
    linkedinUrl: 'https://www.linkedin.com/in/aviskha-kalita',
    linkedinStatus: 'DM_SENT',
    linkedinThreadId: '2-thread==',
    ...overrides,
  };
}

const APPROVED: FollowupLifecycle = {
  state: 'approved',
  approvedText: 'Hi Aviskha Kalita, I wanted to follow up…',
  round: 1,
};

// ─── tests ──────────────────────────────────────────────────────────────────

describe('followup provider — nextDue', () => {
  it('returns null when no DM_SENT contact has an approved follow-up', async () => {
    const f = makeFixture(
      [dmSent(1)],
      { 1: { state: 'drafted', renderedBody: 'x', dueAt: 'y', round: 1 } },
      { sent: true },
    );
    const provider = createFollowupActionProvider(f.deps);

    expect(await provider.nextDue()).toBeNull();
  });

  it('picks the oldest approved follow-up', async () => {
    const f = makeFixture(
      [dmSent(3), dmSent(7)],
      { 3: APPROVED, 7: APPROVED },
      { sent: true },
    );
    const provider = createFollowupActionProvider(f.deps);

    expect((await provider.nextDue())?.contactId).toBe(3);
  });
});

describe('followup provider — execute', () => {
  it('sends the approved text into the existing thread and records followup_sent', async () => {
    const f = makeFixture([dmSent(1)], { 1: APPROVED }, { sent: true });
    const provider = createFollowupActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('ok');
    expect(f.replyCalls).toEqual([
      { threadId: '2-thread==', message: APPROVED.state === 'approved' ? APPROVED.approvedText : '' },
    ]);
    expect(f.sendCalls).toHaveLength(0);
    expect(f.events).toHaveLength(1);
    expect(f.events[0]?.event).toEqual({
      type: 'followup_sent',
      payload: { via: 'linkedin_mcp', round: 1 },
    });
    // Status untouched: the contact stays DM_SENT until a reply.
    expect(f.store.get(1)?.linkedinStatus).toBe('DM_SENT');
  });

  it('no thread id → falls back to send_message from the profile and stores the new thread id', async () => {
    const f = makeFixture(
      [dmSent(1, { linkedinThreadId: null })],
      { 1: APPROVED },
      { sent: true, thread_id: '2-new==' },
    );
    const provider = createFollowupActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('ok');
    expect(f.sendCalls).toEqual([
      { username: 'aviskha-kalita', message: APPROVED.state === 'approved' ? APPROVED.approvedText : '' },
    ]);
    expect(f.replyCalls).toHaveLength(0);
    expect(f.threadIds.get(1)).toBe('2-new==');
    expect(f.events[0]?.event.payload).toEqual({
      via: 'linkedin_mcp',
      threadId: '2-new==',
      round: 1,
    });
  });

  it('dismissed between nextDue and execute → no send', async () => {
    const f = makeFixture([dmSent(1)], { 1: APPROVED }, { sent: true });
    const provider = createFollowupActionProvider(f.deps);
    const action = await provider.nextDue();

    f.lifecycleMap.set(1, { state: 'dismissed' });

    const outcome = await action?.execute();

    expect(outcome?.outcome).toBe('already_done');
    expect(f.replyCalls).toHaveLength(0);
    expect(f.events).toHaveLength(0);
  });

  it('reply arrived (no longer DM_SENT) → no send', async () => {
    const f = makeFixture([dmSent(1)], { 1: APPROVED }, { sent: true });
    const provider = createFollowupActionProvider(f.deps);
    const action = await provider.nextDue();

    f.store.get(1)!.linkedinStatus = 'REPLIED';

    const outcome = await action?.execute();

    expect(outcome?.outcome).toBe('already_done');
    expect(f.replyCalls).toHaveLength(0);
  });

  it('composer_unavailable → followup skip event, lifecycle ends, status untouched', async () => {
    const f = makeFixture([dmSent(1)], { 1: APPROVED }, {
      sent: false,
      status: 'composer_unavailable',
      message: 'quick-reply only',
    });
    const provider = createFollowupActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('skipped_permanent');
    expect(f.events[0]?.event).toEqual({
      type: 'queue_skipped',
      payload: { kind: 'followup', reason: 'quick-reply only', via: 'linkedin_mcp' },
    });
    expect(f.store.get(1)?.linkedinStatus).toBe('DM_SENT');
    expect(await provider.nextDue()).toBeNull(); // lifecycle ended
  });

  it('checkpoint-class result → no events, scheduler decides', async () => {
    const f = makeFixture([dmSent(1)], { 1: APPROVED }, {
      sent: false,
      status: 'send_failed',
    });
    const provider = createFollowupActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('checkpoint');
    expect(f.events).toHaveLength(0);
  });

  it('after a successful send the contact is no longer due (one per contact)', async () => {
    const f = makeFixture([dmSent(1)], { 1: APPROVED }, { sent: true });
    const provider = createFollowupActionProvider(f.deps);

    await (await provider.nextDue())?.execute();

    expect(await provider.nextDue()).toBeNull();
    expect(f.replyCalls).toHaveLength(1);
  });
});
