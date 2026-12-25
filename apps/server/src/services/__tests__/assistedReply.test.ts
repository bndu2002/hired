/**
 * Assisted-reply tests (Phase 9, Dec 25 2026): the gate rules (REPLIED +
 * thread id + kill switch), delivery + event trail + immediate snapshot
 * refresh, and checkpoint → breaker.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Contact } from '../../db/repositories/contact.repo.js';

vi.mock('../../db/repositories/contact.repo.js', () => ({
  getById: vi.fn(),
}));
vi.mock('../../db/repositories/event.repo.js', () => ({
  append: vi.fn(async () => undefined),
}));
vi.mock('../../db/repositories/setting.repo.js', () => ({
  get: vi.fn(),
}));
const tripBreaker = vi.fn(async (_reason: string) => undefined);
vi.mock('../linkedinAutomation.js', () => ({
  automationScheduler: { tripBreaker: (r: string) => tripBreaker(r) },
}));
const replyToConversation = vi.fn();
const getConversation = vi.fn();
vi.mock('../linkedinMcp.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../linkedinMcp.js')>();
  return {
    ...actual,
    getLinkedInMcp: () => ({
      replyToConversation: (t: string, m: string) => replyToConversation(t, m),
      getConversation: (s: unknown) => getConversation(s),
    }),
  };
});

import * as contactRepo from '../../db/repositories/contact.repo.js';
import * as eventRepo from '../../db/repositories/event.repo.js';
import * as settingRepo from '../../db/repositories/setting.repo.js';
import { SETTING_KEYS } from '../settingsSeeder.js';
import { sendAssistedReply } from '../assistedReply.js';

function replied(overrides: Partial<Contact> = {}): Contact {
  return {
    id: 157,
    runId: 1,
    name: 'Medaboina Ganesh',
    title: null,
    tenureHint: null,
    email: null,
    emailVerified: false,
    emailFoundVia: null,
    emailVerifiedVia: null,
    linkedinUrl: 'https://www.linkedin.com/in/ganesh',
    gmailStatus: 'PENDING',
    linkedinStatus: 'REPLIED',
    gmailThreadId: null,
    linkedinThreadId: '2-thread==',
    linkedinDmDraft: null,
    discoveredVia: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(settingRepo.get).mockImplementation(async (key: string) => {
    if (key === SETTING_KEYS.linkedinAutomationEnabled) {
      return { key, value: 'true', updatedAt: '' } as never;
    }
    return null;
  });
  replyToConversation.mockResolvedValue({ sent: true, status: 'sent' });
  getConversation.mockResolvedValue({
    sections: { conversation: 'Ganesh: hi\nVandana Sharma: my reply' },
  });
});

describe('sendAssistedReply', () => {
  it('delivers her exact text, records the event, refreshes the snapshot', async () => {
    vi.mocked(contactRepo.getById).mockResolvedValue(replied());

    const r = await sendAssistedReply({ contactId: 157, text: 'Thanks Ganesh!' });

    expect(r.status).toBe('sent');
    expect(replyToConversation).toHaveBeenCalledWith('2-thread==', 'Thanks Ganesh!');
    const types = vi.mocked(eventRepo.append).mock.calls.map(([, e]) => e.type);
    expect(types).toEqual(['assisted_reply_sent', 'thread_snapshot_updated']);
    const [, sentEvent] = vi.mocked(eventRepo.append).mock.calls[0]!;
    expect(sentEvent.payload).toMatchObject({
      via: 'linkedin_mcp',
      threadId: '2-thread==',
      text: 'Thanks Ganesh!',
    });
  });

  it('non-REPLIED contact → illegal_state, nothing sent', async () => {
    vi.mocked(contactRepo.getById).mockResolvedValue(
      replied({ linkedinStatus: 'DM_SENT' }),
    );
    const r = await sendAssistedReply({ contactId: 157, text: 'x' });
    expect(r.status).toBe('illegal_state');
    expect(replyToConversation).not.toHaveBeenCalled();
  });

  it('missing thread id → illegal_state', async () => {
    vi.mocked(contactRepo.getById).mockResolvedValue(
      replied({ linkedinThreadId: null }),
    );
    expect((await sendAssistedReply({ contactId: 157, text: 'x' })).status).toBe(
      'illegal_state',
    );
  });

  it('kill switch off → automation_paused with the stored reason', async () => {
    vi.mocked(settingRepo.get).mockImplementation(async (key: string) => {
      if (key === SETTING_KEYS.linkedinAutomationEnabled) {
        return { key, value: 'false', updatedAt: '' } as never;
      }
      if (key === SETTING_KEYS.linkedinAutomationPausedReason) {
        return { key, value: 'login checkpoint', updatedAt: '' } as never;
      }
      return null;
    });
    vi.mocked(contactRepo.getById).mockResolvedValue(replied());

    const r = await sendAssistedReply({ contactId: 157, text: 'x' });
    expect(r).toMatchObject({ status: 'automation_paused', reason: 'login checkpoint' });
    expect(replyToConversation).not.toHaveBeenCalled();
  });

  it('send not verified (sent !== true) → send_failed, no event', async () => {
    replyToConversation.mockResolvedValue({ sent: false, status: 'send_failed' });
    vi.mocked(contactRepo.getById).mockResolvedValue(replied());

    const r = await sendAssistedReply({ contactId: 157, text: 'x' });
    expect(r.status).toBe('send_failed');
    expect(eventRepo.append).not.toHaveBeenCalled();
  });

  it('checkpoint-classed failure trips the breaker', async () => {
    replyToConversation.mockRejectedValue(
      new Error('A LinkedIn login window is open — checkpoint'),
    );
    vi.mocked(contactRepo.getById).mockResolvedValue(replied());

    const r = await sendAssistedReply({ contactId: 157, text: 'x' });
    expect(r.status).toBe('send_failed');
    expect(tripBreaker).toHaveBeenCalledTimes(1);
  });

  it('post-send snapshot refresh failure is non-fatal', async () => {
    getConversation.mockRejectedValue(new Error('transient'));
    vi.mocked(contactRepo.getById).mockResolvedValue(replied());

    const r = await sendAssistedReply({ contactId: 157, text: 'ok' });
    expect(r.status).toBe('sent');
    const types = vi.mocked(eventRepo.append).mock.calls.map(([, e]) => e.type);
    expect(types).toEqual(['assisted_reply_sent']);
  });
});
