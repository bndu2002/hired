/**
 * Approvals service tests (tasks.md § 8.6) — the D11 human gate.
 *
 * Uses vi.mock on the repos (same style a thin service warrants): the gate
 * logic is all in the state machine + ordering of writes.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Contact } from '../../db/repositories/contact.repo.js';

vi.mock('../../db/repositories/contact.repo.js', () => ({
  getById: vi.fn(),
  updateLinkedinDmDraft: vi.fn(async () => undefined),
  updateLinkedinStatus: vi.fn(async () => undefined),
}));
vi.mock('../../db/repositories/event.repo.js', () => ({
  append: vi.fn(async () => undefined),
}));

import * as contactRepo from '../../db/repositories/contact.repo.js';
import * as eventRepo from '../../db/repositories/event.repo.js';
import { approveDm } from '../approvals.js';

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
    linkedinStatus: 'DM_DRAFTED',
    gmailThreadId: null,
    linkedinThreadId: null,
    linkedinDmDraft: 'original draft',
    discoveredVia: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('approveDm', () => {
  it('approves a drafted DM: stores the exact text, appends the event, flips status', async () => {
    vi.mocked(contactRepo.getById).mockResolvedValue(contact());

    const result = await approveDm({ contactId: 1, text: 'edited final text' });

    expect(result).toEqual({
      status: 'ok',
      contactId: 1,
      from: 'DM_DRAFTED',
      to: 'DM_APPROVED',
    });
    // The user may have edited — the APPROVED text is what gets stored.
    expect(contactRepo.updateLinkedinDmDraft).toHaveBeenCalledWith(
      1,
      'edited final text',
    );
    expect(eventRepo.append).toHaveBeenCalledWith(1, {
      type: 'linkedin_dm_approved',
      payload: { approvedText: 'edited final text' },
    });
    expect(contactRepo.updateLinkedinStatus).toHaveBeenCalledWith(
      1,
      'DM_APPROVED',
    );
    // Ordering invariant: the draft column holds the approved text BEFORE
    // the status flip makes the contact visible to the send provider.
    const draftOrder = vi.mocked(contactRepo.updateLinkedinDmDraft).mock
      .invocationCallOrder[0];
    const statusOrder = vi.mocked(contactRepo.updateLinkedinStatus).mock
      .invocationCallOrder[0];
    expect(draftOrder).toBeLessThan(statusOrder ?? Infinity);
  });

  it('missing contact → contact_not_found', async () => {
    vi.mocked(contactRepo.getById).mockResolvedValue(null);

    expect(await approveDm({ contactId: 99, text: 'x' })).toEqual({
      status: 'contact_not_found',
      contactId: 99,
    });
    expect(eventRepo.append).not.toHaveBeenCalled();
  });

  it('double-approve → already_approved, no duplicate event, text NOT replaced', async () => {
    vi.mocked(contactRepo.getById).mockResolvedValue(
      contact({ linkedinStatus: 'DM_APPROVED', linkedinDmDraft: 'approved v1' }),
    );

    const result = await approveDm({ contactId: 1, text: 'sneaky new text' });

    expect(result.status).toBe('already_approved');
    expect(eventRepo.append).not.toHaveBeenCalled();
    expect(contactRepo.updateLinkedinDmDraft).not.toHaveBeenCalled();
  });

  it.each(['PENDING', 'CONNECTED', 'DM_SENT', 'REPLIED', 'SKIPPED'] as const)(
    'approve from %s → illegal_state',
    async (status) => {
      vi.mocked(contactRepo.getById).mockResolvedValue(
        contact({ linkedinStatus: status }),
      );

      const result = await approveDm({ contactId: 1, text: 'x' });

      expect(result.status).toBe('illegal_state');
      expect(eventRepo.append).not.toHaveBeenCalled();
      expect(contactRepo.updateLinkedinDmDraft).not.toHaveBeenCalled();
    },
  );
});
