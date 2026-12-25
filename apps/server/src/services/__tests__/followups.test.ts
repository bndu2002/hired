/**
 * Follow-up lifecycle tests (tasks.md § 8.7): the pure reducer, the
 * detector's cadence + one-per-contact rules, and the approve/dismiss gate.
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
  get: vi.fn(),
}));
vi.mock('../../db/repositories/run.repo.js', () => ({
  getRunById: vi.fn(async () => ({ id: 1, jobId: 10 })),
}));
vi.mock('../../db/repositories/job.repo.js', () => ({
  getJobById: vi.fn(async () => ({
    id: 10,
    jobTitle: 'Full Stack Developer - Cloud & Security',
    companyName: 'Uplers',
    jobUrl: 'https://example.com/job',
  })),
}));

import * as contactRepo from '../../db/repositories/contact.repo.js';
import * as eventRepo from '../../db/repositories/event.repo.js';
import * as settingRepo from '../../db/repositories/setting.repo.js';
import { SETTING_KEYS } from '../settingsSeeder.js';
import {
  approveFollowup,
  detectAndDraftFollowups,
  dismissFollowup,
  reduceFollowupLifecycle,
} from '../followups.js';

// ─── helpers ────────────────────────────────────────────────────────────────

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

function contact(overrides: Partial<Contact> = {}): Contact {
  return {
    id: 1,
    runId: 1,
    name: 'Aviskha Kalita',
    title: null,
    tenureHint: null,
    email: null,
    emailVerified: false,
    emailFoundVia: null,
    emailVerifiedVia: null,
    linkedinUrl: 'https://www.linkedin.com/in/aviskha-kalita',
    gmailStatus: 'PENDING',
    linkedinStatus: 'DM_SENT',
    gmailThreadId: null,
    linkedinThreadId: null,
    linkedinDmDraft: 'dm text',
    discoveredVia: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

const FOLLOWUP_TEMPLATE =
  'Hi {{outreachEmployeeName}},\n\nI wanted to follow up on the {{jobTitle}} and see if there’s any update. Still very keen on the role.';
const FOLLOWUP_TEMPLATE_2 =
  'Hi {{outreachEmployeeName}}, just one last nudge on the {{jobTitle}} role at {{companyName}} — no worries at all if you can’t help with this one. Thanks either way!';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(settingRepo.get).mockImplementation(async (key: string) => {
    if (key === SETTING_KEYS.linkedinFollowupTemplate) {
      return { key, value: FOLLOWUP_TEMPLATE, updatedAt: '' } as never;
    }
    if (key === SETTING_KEYS.linkedinFollowupTemplate2) {
      return { key, value: FOLLOWUP_TEMPLATE_2, updatedAt: '' } as never;
    }
    if (key === SETTING_KEYS.linkedinFollowupAfterBusinessDays) {
      return { key, value: '3', updatedAt: '' } as never;
    }
    if (key === SETTING_KEYS.linkedinFollowup2AfterBusinessDays) {
      return { key, value: '5', updatedAt: '' } as never;
    }
    return null;
  });
});

// ─── reducer (pure) ─────────────────────────────────────────────────────────

describe('reduceFollowupLifecycle', () => {
  it('empty stream → none, no last-send date, round 0', () => {
    expect(reduceFollowupLifecycle([])).toEqual({
      state: 'none',
      lastDmSentAt: null,
      roundsSent: 0,
      lastFollowupSentAt: null,
    });
  });

  it('dm_sent → none with the send timestamp', () => {
    const r = reduceFollowupLifecycle([
      row(1, 'linkedin_dm_sent', {}, '2026-12-03T09:00:00.000Z'),
    ]);
    expect(r.state).toBe('none');
    if (r.state === 'none') {
      expect(r.lastDmSentAt?.toISOString()).toBe('2026-12-03T09:00:00.000Z');
    }
  });

  it('drafted → approved → sent walks the lifecycle', () => {
    const events = [
      row(1, 'linkedin_dm_sent', {}, '2026-12-03T09:00:00.000Z'),
      row(1, 'followup_drafted', { renderedBody: 'body', dueAt: 'x' }, '2026-12-08T09:00:00.000Z'),
    ];
    expect(reduceFollowupLifecycle(events)).toMatchObject({
      state: 'drafted',
      renderedBody: 'body',
    });

    events.push(
      row(1, 'followup_approved', { approvedText: 'edited body' }, '2026-12-08T10:00:00.000Z'),
    );
    expect(reduceFollowupLifecycle(events)).toEqual({
      state: 'approved',
      approvedText: 'edited body',
      round: 1,
    });

    // Round 1 sent → back to 'none' with the round counted; round 2's
    // cadence anchors on this send.
    events.push(row(1, 'followup_sent', { via: 'linkedin_mcp' }, '2026-12-08T11:00:00.000Z'));
    expect(reduceFollowupLifecycle(events)).toEqual({
      state: 'none',
      lastDmSentAt: null,
      roundsSent: 1,
      lastFollowupSentAt: new Date('2026-12-08T11:00:00.000Z'),
    });

    // Round 2 drafts/approves/sends → exhausted, never a round 3.
    events.push(
      row(1, 'followup_drafted', { renderedBody: 'closer', dueAt: 'y', round: 2 }, '2026-12-15T09:00:00.000Z'),
    );
    expect(reduceFollowupLifecycle(events)).toMatchObject({
      state: 'drafted',
      round: 2,
    });
    events.push(
      row(1, 'followup_sent', { via: 'linkedin_mcp', round: 2 }, '2026-12-15T11:00:00.000Z'),
    );
    expect(reduceFollowupLifecycle(events)).toEqual({ state: 'exhausted' });
  });

  it('queue_skipped(followup) dismisses; other skip kinds are ignored', () => {
    expect(
      reduceFollowupLifecycle([
        row(1, 'followup_drafted', { renderedBody: 'b', dueAt: 'x' }, 't'),
        row(1, 'queue_skipped', { kind: 'followup' }, 't2'),
      ]),
    ).toEqual({ state: 'dismissed' });

    expect(
      reduceFollowupLifecycle([
        row(1, 'followup_drafted', { renderedBody: 'b', dueAt: 'x' }, 't'),
        row(1, 'queue_skipped', { kind: 'dm' }, 't2'),
      ]),
    ).toMatchObject({ state: 'drafted' });
  });

  it('two sends are terminal (exhausted) — a later draft is ignored', () => {
    expect(
      reduceFollowupLifecycle([
        row(1, 'followup_sent', { round: 1 }, 't'),
        row(1, 'followup_sent', { round: 2 }, 't2'),
        row(1, 'followup_drafted', { renderedBody: 'again', dueAt: 'x' }, 't3'),
      ]),
    ).toEqual({ state: 'exhausted' });
  });

  it('dismissal is terminal ACROSS rounds — round 2 never drafts after it', () => {
    expect(
      reduceFollowupLifecycle([
        row(1, 'followup_sent', { round: 1 }, 't'),
        row(1, 'queue_skipped', { kind: 'followup' }, 't2'),
        row(1, 'followup_drafted', { renderedBody: 'again', dueAt: 'x' }, 't3'),
      ]),
    ).toEqual({ state: 'dismissed' });
  });
});

// ─── detector ───────────────────────────────────────────────────────────────

describe('detectAndDraftFollowups', () => {
  const NOW = new Date(2026, 11, 9, 12, 0); // Wed Dec 9 2026

  it('drafts the rendered template for a due contact', async () => {
    vi.mocked(contactRepo.listByLinkedinStatus).mockResolvedValue([contact()]);
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([
      // DM sent Thu Dec 3 → due Tue Dec 8 → Wed Dec 9 is past due.
      row(1, 'linkedin_dm_sent', {}, new Date(2026, 11, 3, 9, 0).toISOString()),
    ]);

    const drafted = await detectAndDraftFollowups(NOW);

    expect(drafted).toBe(1);
    expect(eventRepo.append).toHaveBeenCalledTimes(1);
    const [contactId, event] = vi.mocked(eventRepo.append).mock.calls[0]!;
    expect(contactId).toBe(1);
    expect(event.type).toBe('followup_drafted');
    if (event.type === 'followup_drafted') {
      expect(event.payload.renderedBody).toBe(
        'Hi Aviskha Kalita,\n\nI wanted to follow up on the Full Stack Developer - Cloud & Security and see if there’s any update. Still very keen on the role.',
      );
      expect(event.payload.dueAt).toBe(NOW.toISOString());
    }
  });

  it('not yet due → nothing drafted', async () => {
    vi.mocked(contactRepo.listByLinkedinStatus).mockResolvedValue([contact()]);
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([
      row(1, 'linkedin_dm_sent', {}, new Date(2026, 11, 8, 9, 0).toISOString()),
    ]);

    expect(await detectAndDraftFollowups(NOW)).toBe(0);
    expect(eventRepo.append).not.toHaveBeenCalled();
  });

  it('a dismissal → never drafts again, any round', async () => {
    vi.mocked(contactRepo.listByLinkedinStatus).mockResolvedValue([contact()]);
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([
      row(1, 'linkedin_dm_sent', {}, new Date(2026, 10, 1).toISOString()),
      row(1, 'queue_skipped', { kind: 'followup' }, new Date(2026, 10, 10).toISOString()),
    ]);

    expect(await detectAndDraftFollowups(NOW)).toBe(0);
  });

  it('round 2: drafts the SOFTER template 5 business days after round 1 sent', async () => {
    vi.mocked(contactRepo.listByLinkedinStatus).mockResolvedValue([contact()]);
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([
      row(1, 'linkedin_dm_sent', {}, new Date(2026, 10, 25).toISOString()),
      // Round 1 went out Tue Dec 1 → +5 business days = Tue Dec 8 → NOW
      // (Wed Dec 9) is past due.
      row(1, 'followup_sent', { via: 'linkedin_mcp', round: 1 }, new Date(2026, 11, 1, 9, 0).toISOString()),
    ]);

    expect(await detectAndDraftFollowups(NOW)).toBe(1);
    const [, event] = vi.mocked(eventRepo.append).mock.calls[0]!;
    expect(event.type).toBe('followup_drafted');
    if (event.type === 'followup_drafted') {
      expect(event.payload.round).toBe(2);
      expect(event.payload.renderedBody).toBe(
        'Hi Aviskha Kalita, just one last nudge on the Full Stack Developer - Cloud & Security role at Uplers — no worries at all if you can’t help with this one. Thanks either way!',
      );
    }
  });

  it('round 2 not yet due (within 5 business days of round 1) → nothing', async () => {
    vi.mocked(contactRepo.listByLinkedinStatus).mockResolvedValue([contact()]);
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([
      row(1, 'linkedin_dm_sent', {}, new Date(2026, 10, 25).toISOString()),
      // Round 1 sent Fri Dec 4 → +5bd = Fri Dec 11 → NOW (Wed Dec 9) too early.
      row(1, 'followup_sent', { via: 'linkedin_mcp', round: 1 }, new Date(2026, 11, 4, 9, 0).toISOString()),
    ]);

    expect(await detectAndDraftFollowups(NOW)).toBe(0);
    expect(eventRepo.append).not.toHaveBeenCalled();
  });

  it('both rounds sent → exhausted, never drafts a third', async () => {
    vi.mocked(contactRepo.listByLinkedinStatus).mockResolvedValue([contact()]);
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([
      row(1, 'linkedin_dm_sent', {}, new Date(2026, 10, 1).toISOString()),
      row(1, 'followup_sent', { round: 1 }, new Date(2026, 10, 10).toISOString()),
      row(1, 'followup_sent', { round: 2 }, new Date(2026, 10, 20).toISOString()),
    ]);

    expect(await detectAndDraftFollowups(NOW)).toBe(0);
    expect(eventRepo.append).not.toHaveBeenCalled();
  });

  it('missing template → skipped loudly, never guessed', async () => {
    vi.mocked(settingRepo.get).mockResolvedValue(null);
    vi.mocked(contactRepo.listByLinkedinStatus).mockResolvedValue([contact()]);
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([
      row(1, 'linkedin_dm_sent', {}, new Date(2026, 11, 1).toISOString()),
    ]);

    expect(await detectAndDraftFollowups(NOW)).toBe(0);
    expect(eventRepo.append).not.toHaveBeenCalled();
  });
});

// ─── approve / dismiss ──────────────────────────────────────────────────────

describe('approveFollowup / dismissFollowup', () => {
  it('approve writes followup_approved with the exact text', async () => {
    vi.mocked(contactRepo.getById).mockResolvedValue(contact());
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([
      row(1, 'followup_drafted', { renderedBody: 'draft', dueAt: 'x' }, 't'),
    ]);

    const result = await approveFollowup({ contactId: 1, text: 'edited text' });

    expect(result.status).toBe('ok');
    expect(eventRepo.append).toHaveBeenCalledWith(1, {
      type: 'followup_approved',
      payload: { approvedText: 'edited text' },
    });
  });

  it('approve without a draft → illegal_state', async () => {
    vi.mocked(contactRepo.getById).mockResolvedValue(contact());
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([]);

    const result = await approveFollowup({ contactId: 1, text: 'x' });
    expect(result.status).toBe('illegal_state');
    expect(eventRepo.append).not.toHaveBeenCalled();
  });

  it('approve after a reply (no longer DM_SENT) → illegal_state', async () => {
    vi.mocked(contactRepo.getById).mockResolvedValue(
      contact({ linkedinStatus: 'REPLIED' }),
    );
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([
      row(1, 'followup_drafted', { renderedBody: 'draft', dueAt: 'x' }, 't'),
    ]);

    expect((await approveFollowup({ contactId: 1, text: 'x' })).status).toBe(
      'illegal_state',
    );
  });

  it('dismiss works from drafted and approved, writes the followup skip', async () => {
    vi.mocked(contactRepo.getById).mockResolvedValue(contact());
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([
      row(1, 'followup_drafted', { renderedBody: 'd', dueAt: 'x' }, 't'),
      row(1, 'followup_approved', { approvedText: 'a' }, 't2'),
    ]);

    const result = await dismissFollowup({ contactId: 1 });

    expect(result.status).toBe('ok');
    expect(eventRepo.append).toHaveBeenCalledWith(1, {
      type: 'queue_skipped',
      payload: { kind: 'followup', reason: 'dismissed by user' },
    });
  });

  it('dismiss after sent → illegal_state (nothing to cancel)', async () => {
    vi.mocked(contactRepo.getById).mockResolvedValue(contact());
    vi.mocked(eventRepo.listByContactsAndTypes).mockResolvedValue([
      row(1, 'followup_sent', {}, 't'),
    ]);

    expect((await dismissFollowup({ contactId: 1 })).status).toBe(
      'illegal_state',
    );
  });
});
