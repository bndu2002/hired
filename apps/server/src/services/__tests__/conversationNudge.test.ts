/**
 * Conversation-nudge tests (Dec 25 2026): the per-stall lifecycle reducer
 * and the detector's gating (watched + stalled + one-per-stall + fail-closed
 * LLM drafting).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventRow } from '@hired/types';
import type { Contact } from '../../db/repositories/contact.repo.js';

vi.mock('../../db/repositories/contact.repo.js', () => ({
  getById: vi.fn(),
  listByLinkedinStatus: vi.fn(async () => []),
  listWithJobByLinkedinStatus: vi.fn(async () => []),
}));
vi.mock('../../db/repositories/event.repo.js', () => ({
  append: vi.fn(async () => undefined),
  listByContactsAndTypes: vi.fn(async () => []),
}));
vi.mock('../../db/repositories/setting.repo.js', () => ({
  get: vi.fn(async () => null),
}));
vi.mock('../../db/repositories/run.repo.js', () => ({
  getRunById: vi.fn(async () => ({ id: 1, jobId: 10 })),
}));
vi.mock('../../db/repositories/job.repo.js', () => ({
  getJobById: vi.fn(async () => ({
    id: 10,
    jobTitle: 'Full-Stack AI Engineer',
    companyName: 'Freedom Property Investors',
    jobUrl: 'https://example.com/job',
  })),
}));
vi.mock('../openaiNudge.js', () => ({
  generateNudgeOpenAI: vi.fn(async () => 'Hope the holidays were great!'),
}));

import * as contactRepo from '../../db/repositories/contact.repo.js';
import * as eventRepo from '../../db/repositories/event.repo.js';
import { generateNudgeOpenAI } from '../openaiNudge.js';
import {
  detectAndDraftNudges,
  reduceNudgeLifecycle,
} from '../conversationNudge.js';

let eventId = 0;
function row(
  contactId: number,
  eventType: EventRow['eventType'],
  payload: Record<string, unknown>,
  createdAt: string,
): EventRow {
  eventId += 1;
  return { id: eventId, contactId, eventType, payload, createdAt };
}

function repliedContact(overrides: Partial<Contact> = {}): Contact {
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

// NOW: Thu Dec 24 2026 reply + 5 business days → due Thu Dec 31; test at Jan 4.
const NOW = new Date('2027-01-04T12:00:00.000Z');
const REPLY_AT = '2026-12-24T15:35:00.000Z';
const INBOUND = row(
  157,
  'reply_received',
  {
    channel: 'linkedin',
    snippet: 'I will update you once I get a chance to review it',
    threadSnapshot: 'Vandana: hi\nGanesh: I will update you…',
  },
  REPLY_AT,
);

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── reducer ────────────────────────────────────────────────────────────────

describe('reduceNudgeLifecycle', () => {
  const lastInboundAt = new Date(REPLY_AT);

  it('no nudge events → none', () => {
    expect(reduceNudgeLifecycle([INBOUND], lastInboundAt)).toEqual({
      state: 'none',
    });
  });

  it('nudge events BEFORE the latest inbound belong to an older stall', () => {
    const events = [
      row(157, 'nudge_sent', {}, '2026-12-20T10:00:00.000Z'),
      INBOUND,
    ];
    expect(reduceNudgeLifecycle(events, lastInboundAt)).toEqual({
      state: 'none', // new inbound reset the slate — can nudge again later
    });
  });

  it('drafted → approved → sent within the current stall', () => {
    const events = [
      INBOUND,
      row(157, 'nudge_drafted', { renderedBody: 'd', basedOnSnippet: 's' }, '2027-01-02T10:00:00.000Z'),
    ];
    expect(reduceNudgeLifecycle(events, lastInboundAt)).toMatchObject({
      state: 'drafted',
      renderedBody: 'd',
    });
    events.push(
      row(157, 'nudge_approved', { approvedText: 'edited' }, '2027-01-02T11:00:00.000Z'),
    );
    expect(reduceNudgeLifecycle(events, lastInboundAt)).toEqual({
      state: 'approved',
      approvedText: 'edited',
    });
    events.push(row(157, 'nudge_sent', {}, '2027-01-02T12:00:00.000Z'));
    expect(reduceNudgeLifecycle(events, lastInboundAt)).toEqual({
      state: 'sent',
    });
  });

  it('dismissal is terminal across stalls, whenever it happened', () => {
    const events = [
      row(157, 'queue_skipped', { kind: 'nudge' }, '2026-12-01T10:00:00.000Z'),
      INBOUND,
    ];
    expect(reduceNudgeLifecycle(events, lastInboundAt)).toEqual({
      state: 'dismissed',
    });
  });
});

// ─── detector ───────────────────────────────────────────────────────────────

describe('detectAndDraftNudges', () => {
  it('watched + stalled → LLM draft appended with the inbound snippet', async () => {
    vi.mocked(contactRepo.listByLinkedinStatus).mockResolvedValue([
      repliedContact(),
    ]);
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([INBOUND]);

    expect(await detectAndDraftNudges(NOW)).toBe(1);
    const [contactId, event] = vi.mocked(eventRepo.append).mock.calls[0]!;
    expect(contactId).toBe(157);
    expect(event.type).toBe('nudge_drafted');
    if (event.type === 'nudge_drafted') {
      expect(event.payload.renderedBody).toBe('Hope the holidays were great!');
      expect(event.payload.basedOnSnippet).toContain('update you');
    }
  });

  it('not yet stalled (within the cadence) → nothing', async () => {
    vi.mocked(contactRepo.listByLinkedinStatus).mockResolvedValue([
      repliedContact(),
    ]);
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([INBOUND]);

    expect(await detectAndDraftNudges(new Date('2026-12-26T12:00:00.000Z'))).toBe(0);
    expect(eventRepo.append).not.toHaveBeenCalled();
  });

  it('not watched (negative classification) → nothing', async () => {
    vi.mocked(contactRepo.listByLinkedinStatus).mockResolvedValue([
      repliedContact(),
    ]);
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([
      INBOUND,
      row(157, 'reply_classified', { sentiment: 'NEGATIVE', intent: 'x' }, '2026-12-24T16:00:00.000Z'),
    ]);

    expect(await detectAndDraftNudges(NOW)).toBe(0);
  });

  it('already nudged this stall → nothing (one per stall)', async () => {
    vi.mocked(contactRepo.listByLinkedinStatus).mockResolvedValue([
      repliedContact(),
    ]);
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([
      INBOUND,
      row(157, 'nudge_sent', {}, '2027-01-02T10:00:00.000Z'),
    ]);

    expect(await detectAndDraftNudges(NOW)).toBe(0);
  });

  it('LLM draft fails → fail-closed skip, nothing appended', async () => {
    vi.mocked(generateNudgeOpenAI).mockResolvedValueOnce(null);
    vi.mocked(contactRepo.listByLinkedinStatus).mockResolvedValue([
      repliedContact(),
    ]);
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([INBOUND]);

    expect(await detectAndDraftNudges(NOW)).toBe(0);
    expect(eventRepo.append).not.toHaveBeenCalled();
  });

  it('14+ days silent → watch itself lapsed, no nudge', async () => {
    vi.mocked(contactRepo.listByLinkedinStatus).mockResolvedValue([
      repliedContact(),
    ]);
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([
      row(157, 'reply_received', { snippet: 'old' }, '2026-11-01T10:00:00.000Z'),
    ]);

    expect(await detectAndDraftNudges(NOW)).toBe(0);
  });
});
