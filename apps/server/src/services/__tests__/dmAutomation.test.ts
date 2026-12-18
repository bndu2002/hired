/**
 * DM automation provider tests (tasks.md § 8.6, send side).
 *
 * Same in-memory fixture style as connectAutomation.test.ts. The core
 * invariants: only DM_APPROVED contacts are sendable, the stored approved
 * text is exactly what goes out, `sent: true` is the only success, and the
 * returned thread id is persisted for the reply poller.
 */

import { describe, expect, it } from 'vitest';
import type { AppEvent, LinkedinStatus } from '@hired/types';
import {
  createDmActionProvider,
  type DmCandidate,
  type DmProviderDeps,
} from '../dmAutomation.js';
import type { MessageResult } from '../linkedinMcp.js';

// ─── fixture ────────────────────────────────────────────────────────────────

type FixtureContact = DmCandidate & { linkedinStatus: LinkedinStatus };

interface SentCall {
  username: string;
  message: string;
}

function makeFixture(
  contacts: FixtureContact[],
  mcpResult: MessageResult | (() => MessageResult),
  options?: {
    attachRequested?: boolean;
    resumePath?: string | null;
    attachResult?: MessageResult | (() => MessageResult);
    /** Thread id the fixture inbox resolves for any name (undefined = no match). */
    inboxThreadId?: string;
  },
) {
  const store = new Map(contacts.map((c) => [c.id, { ...c }]));
  const events: Array<{ contactId: number; event: AppEvent }> = [];
  const sends: SentCall[] = [];
  const attachCalls: Array<{ threadId: string; filePath: string }> = [];
  const threadIds = new Map<number, string>();
  const inboxLookups: string[] = [];

  const deps: DmProviderDeps = {
    getAttachRequested: async () => options?.attachRequested ?? false,
    getResumePath: async () => options?.resumePath ?? null,
    resolveThreadId: async (contactName) => {
      inboxLookups.push(contactName);
      return options?.inboxThreadId;
    },
    sendAttachment: async (threadId, filePath) => {
      attachCalls.push({ threadId, filePath });
      const r = options?.attachResult ?? { sent: true };
      return typeof r === 'function' ? r() : r;
    },
    listApproved: async () =>
      [...store.values()]
        .filter((c) => c.linkedinStatus === 'DM_APPROVED')
        .sort((a, b) => a.id - b.id),
    getContact: async (id) => store.get(id) ?? null,
    appendEvent: async (contactId, event) => {
      events.push({ contactId, event });
    },
    updateLinkedinStatus: async (contactId, status) => {
      const c = store.get(contactId);
      if (c) c.linkedinStatus = status;
    },
    updateLinkedinThreadId: async (contactId, threadId) => {
      threadIds.set(contactId, threadId);
    },
    sendMessage: async (username, message) => {
      sends.push({ username, message });
      return typeof mcpResult === 'function' ? mcpResult() : mcpResult;
    },
  };

  return { deps, store, events, sends, attachCalls, threadIds, inboxLookups };
}

function approved(id: number, overrides: Partial<FixtureContact> = {}): FixtureContact {
  return {
    id,
    name: 'Aviskha Kalita',
    linkedinUrl: 'https://www.linkedin.com/in/aviskha-kalita',
    linkedinStatus: 'DM_APPROVED',
    linkedinDmDraft: 'Hi Aviskha, approved referral message text.',
    ...overrides,
  };
}

// ─── tests ──────────────────────────────────────────────────────────────────

describe('dm provider — nextDue', () => {
  it('returns null when nothing is DM_APPROVED (DM_DRAFTED is NOT sendable)', async () => {
    const f = makeFixture(
      [approved(1, { linkedinStatus: 'DM_DRAFTED' })],
      { sent: true },
    );
    const provider = createDmActionProvider(f.deps);

    expect(await provider.nextDue()).toBeNull();
    expect(f.sends).toHaveLength(0);
  });

  it('picks the oldest approved contact', async () => {
    const f = makeFixture([approved(5), approved(9)], { sent: true });
    const provider = createDmActionProvider(f.deps);

    const action = await provider.nextDue();

    expect(action?.kind).toBe('dm');
    expect(action?.contactId).toBe(5);
  });

  it('auto-skips an approved contact without a usable username', async () => {
    const f = makeFixture(
      [approved(1, { linkedinUrl: null }), approved(2)],
      { sent: true },
    );
    const provider = createDmActionProvider(f.deps);

    const action = await provider.nextDue();

    expect(action?.contactId).toBe(2);
    expect(f.store.get(1)?.linkedinStatus).toBe('SKIPPED');
    expect(f.events[0]?.event.type).toBe('queue_skipped');
  });
});

describe('dm provider — execute', () => {
  it('sends the EXACT stored approved text and records the send + thread id', async () => {
    const f = makeFixture([approved(1)], {
      sent: true,
      thread_id: '2-thread==',
    });
    const provider = createDmActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('ok');
    expect(f.sends).toEqual([
      {
        username: 'aviskha-kalita',
        message: 'Hi Aviskha, approved referral message text.',
      },
    ]);
    expect(f.store.get(1)?.linkedinStatus).toBe('DM_SENT');
    expect(f.events).toHaveLength(1);
    expect(f.events[0]?.event).toEqual({
      type: 'linkedin_dm_sent',
      payload: { via: 'linkedin_mcp', threadId: '2-thread==' },
    });
    expect(f.threadIds.get(1)).toBe('2-thread==');
  });

  it('send result without a thread id still records the send', async () => {
    const f = makeFixture([approved(1)], { sent: true, thread_id: null });
    const provider = createDmActionProvider(f.deps);

    await (await provider.nextDue())?.execute();

    expect(f.events[0]?.event.payload).toEqual({ via: 'linkedin_mcp' });
    expect(f.threadIds.size).toBe(0);
  });

  it('contact un-approved between nextDue and execute → no send (no double DM)', async () => {
    const f = makeFixture([approved(1)], { sent: true });
    const provider = createDmActionProvider(f.deps);
    const action = await provider.nextDue();

    f.store.get(1)!.linkedinStatus = 'SKIPPED';

    const outcome = await action?.execute();

    expect(outcome?.outcome).toBe('already_done');
    expect(f.sends).toHaveLength(0);
    expect(f.events).toHaveLength(0);
  });

  it('composer_unavailable → skipped permanently with reason', async () => {
    const f = makeFixture([approved(1)], {
      sent: false,
      status: 'composer_unavailable',
      message: 'quick-reply-only InMail thread',
    });
    const provider = createDmActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('skipped_permanent');
    expect(f.store.get(1)?.linkedinStatus).toBe('SKIPPED');
    expect(f.events[0]?.event).toEqual({
      type: 'queue_skipped',
      payload: {
        kind: 'dm',
        reason: 'quick-reply-only InMail thread',
        via: 'linkedin_mcp',
      },
    });
  });

  it('composer_occupied → retriable, no events, stays DM_APPROVED', async () => {
    const f = makeFixture([approved(1)], {
      sent: false,
      status: 'composer_occupied',
    });
    const provider = createDmActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('retriable');
    expect(f.events).toHaveLength(0);
    expect(f.store.get(1)?.linkedinStatus).toBe('DM_APPROVED');
  });

  it.each(['enter_to_send_enabled', 'send_failed'] as const)(
    "'%s' → checkpoint (breaker-worthy), no events",
    async (status) => {
      const f = makeFixture([approved(1)], { sent: false, status });
      const provider = createDmActionProvider(f.deps);

      const outcome = await (await provider.nextDue())?.execute();

      expect(outcome?.outcome).toBe('checkpoint');
      expect(f.events).toHaveLength(0);
      expect(f.store.get(1)?.linkedinStatus).toBe('DM_APPROVED');
    },
  );

  it('outcome_unknown → never retried blindly, no events', async () => {
    const f = makeFixture([approved(1)], {
      sent: false,
      status: 'outcome_unknown',
      retry_safe: false,
    });
    const provider = createDmActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('outcome_unknown');
    expect(f.events).toHaveLength(0);
  });

  it('approved contact with no stored draft → skipped (invariant violation)', async () => {
    const f = makeFixture([approved(1, { linkedinDmDraft: null })], {
      sent: true,
    });
    const provider = createDmActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('skipped_permanent');
    expect(f.sends).toHaveLength(0);
    expect(f.store.get(1)?.linkedinStatus).toBe('SKIPPED');
  });

  it('reply raced in DURING the send → no illegal event, no throw (8.9 regression)', async () => {
    const f = makeFixture([approved(1)], { sent: true });
    const provider = createDmActionProvider({
      ...f.deps,
      sendMessage: async (username, message) => {
        f.store.get(1)!.linkedinStatus = 'REPLIED'; // they replied mid-send
        return f.deps.sendMessage(username, message);
      },
    });

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('ok');
    // dm_sent would be illegal from REPLIED — it must be skipped quietly,
    // status untouched, nothing thrown.
    expect(
      f.events.filter((e) => e.event.type === 'linkedin_dm_sent'),
    ).toHaveLength(0);
    expect(f.store.get(1)?.linkedinStatus).toBe('REPLIED');
  });

  it('approved-with-resume → text DM first, then the file into the same thread', async () => {
    const f = makeFixture(
      [approved(1)],
      { sent: true, thread_id: '2-thread==' },
      {
        attachRequested: true,
        resumePath: 'C:/resumes/vandana.pdf',
        attachResult: { sent: true },
      },
    );
    const provider = createDmActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('ok');
    expect(f.attachCalls).toEqual([
      { threadId: '2-thread==', filePath: 'C:/resumes/vandana.pdf' },
    ]);
    expect(f.events[0]?.event.payload).toMatchObject({
      via: 'linkedin_mcp',
      threadId: '2-thread==',
      resumeAttached: true,
    });
  });

  it('attachment failure NEVER fails the action — recorded on the event instead', async () => {
    const f = makeFixture(
      [approved(1)],
      { sent: true, thread_id: '2-thread==' },
      {
        attachRequested: true,
        resumePath: 'C:/resumes/vandana.pdf',
        attachResult: {
          sent: false,
          status: 'attachment_upload_failed',
          message: 'The attachment did not finish uploading in time.',
        },
      },
    );
    const provider = createDmActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('ok'); // the text DM is delivered
    expect(f.store.get(1)?.linkedinStatus).toBe('DM_SENT');
    expect(f.events[0]?.event.payload).toMatchObject({
      resumeAttached: false,
      resumeAttachNote: 'The attachment did not finish uploading in time.',
    });
  });

  it('attach requested but no resume path configured → honest false + note', async () => {
    const f = makeFixture(
      [approved(1)],
      { sent: true, thread_id: '2-thread==' },
      { attachRequested: true, resumePath: null },
    );
    const provider = createDmActionProvider(f.deps);

    await (await provider.nextDue())?.execute();

    expect(f.attachCalls).toHaveLength(0);
    expect(f.events[0]?.event.payload).toMatchObject({
      resumeAttached: false,
      resumeAttachNote: 'linkedin.resume_path is not set',
    });
  });

  it('attachment tool throwing is contained — DM stays recorded', async () => {
    const f = makeFixture(
      [approved(1)],
      { sent: true, thread_id: '2-thread==' },
      {
        attachRequested: true,
        resumePath: 'C:/resumes/vandana.pdf',
        attachResult: () => {
          throw new Error('transport died mid-upload');
        },
      },
    );
    const provider = createDmActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('ok');
    expect(f.events[0]?.event.payload).toMatchObject({
      resumeAttached: false,
      resumeAttachNote: 'transport died mid-upload',
    });
  });

  it('send result without thread id → inbox lookup resolves it, attach proceeds (Dec 18 live finding)', async () => {
    const f = makeFixture(
      [approved(1)],
      { sent: true, thread_id: null }, // new conversation: LinkedIn returns no id
      {
        attachRequested: true,
        resumePath: 'C:/resumes/vandana.pdf',
        attachResult: { sent: true },
        inboxThreadId: '2-from-inbox==',
      },
    );
    const provider = createDmActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('ok');
    expect(f.inboxLookups).toEqual(['Aviskha Kalita']);
    expect(f.attachCalls).toEqual([
      { threadId: '2-from-inbox==', filePath: 'C:/resumes/vandana.pdf' },
    ]);
    // The resolved id is persisted (saves the poller a pass B lookup)
    // and recorded on the event.
    expect(f.threadIds.get(1)).toBe('2-from-inbox==');
    expect(f.events[0]?.event.payload).toMatchObject({
      threadId: '2-from-inbox==',
      resumeAttached: true,
    });
  });

  it('no thread id anywhere (send result + inbox) → honest false + note, DM still recorded', async () => {
    const f = makeFixture(
      [approved(1)],
      { sent: true, thread_id: null },
      { attachRequested: true, resumePath: 'C:/resumes/vandana.pdf' },
    );
    const provider = createDmActionProvider(f.deps);

    const outcome = await (await provider.nextDue())?.execute();

    expect(outcome?.outcome).toBe('ok');
    expect(f.attachCalls).toHaveLength(0);
    expect(f.events[0]?.event.payload).toMatchObject({
      resumeAttached: false,
      resumeAttachNote: 'no thread id from the send result or the inbox lookup',
    });
  });

  it('no attach requested → no inbox lookup, no attach fields on the event', async () => {
    const f = makeFixture([approved(1)], { sent: true, thread_id: null });
    const provider = createDmActionProvider(f.deps);

    await (await provider.nextDue())?.execute();

    expect(f.inboxLookups).toHaveLength(0);
    expect(f.attachCalls).toHaveLength(0);
  });

  it('no attach requested → no attach fields on the event, no attach call', async () => {
    const f = makeFixture([approved(1)], { sent: true, thread_id: '2-t==' });
    const provider = createDmActionProvider(f.deps);

    await (await provider.nextDue())?.execute();

    expect(f.attachCalls).toHaveLength(0);
    expect(f.events[0]?.event.payload).toEqual({
      via: 'linkedin_mcp',
      threadId: '2-t==',
    });
  });

  it('after a successful send the contact is no longer due', async () => {
    const f = makeFixture([approved(1)], { sent: true });
    const provider = createDmActionProvider(f.deps);

    await (await provider.nextDue())?.execute();

    expect(await provider.nextDue()).toBeNull();
    expect(f.sends).toHaveLength(1);
  });
});
