/**
 * Approvals service — the D11 human gate (tasks.md § 8.6).
 *
 * The one invariant everything else hangs off: NO message-bearing send is
 * ever executed without an explicit approval event carrying the exact text
 * the user approved. This service writes that event.
 *
 *   approveDm({ contactId, text }) →
 *     - `linkedin_dm_approved { approvedText: text }` appended
 *     - status DM_DRAFTED → DM_APPROVED
 *     - `contacts.linkedin_dm_draft` overwritten with the approved text,
 *       so the DM send provider (dmAutomation.ts) sends exactly what was
 *       approved — the user may have edited the draft inline before
 *       approving.
 *
 * Un-approve/cancel is the existing skip path (`markSkipped` kind 'dm',
 * legal from DM_APPROVED since phase-8.6). Follow-up approval lands in
 * § 8.7 beside the follow-up detector.
 *
 * Idempotency mirrors linkedinQueue.markSent: already DM_APPROVED →
 * `already_approved` no-op (no duplicate event, and the stored text is NOT
 * silently replaced — to change an approved text, skip and re-draft);
 * anything else illegal → `illegal_state`.
 */

import type { LinkedinStatus } from '@hired/types';
import { makeEvent } from '../core/events.js';
import {
  canApplyLinkedinEvent,
  nextLinkedinStatus,
} from '../core/stateMachines.js';
import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import { logger } from '../logger.js';

export interface ApproveDmInput {
  readonly contactId: number;
  /** The exact text to send — the (possibly edited) draft as approved. */
  readonly text: string;
  /** Also send the resume as a follow-on file message in the same thread
   *  (requires `linkedin.resume_path` to be set). */
  readonly attachResume?: boolean | undefined;
}

export type ApproveDmResult =
  | {
      status: 'ok';
      contactId: number;
      from: LinkedinStatus;
      to: LinkedinStatus;
    }
  | { status: 'contact_not_found'; contactId: number }
  | {
      status: 'already_approved';
      contactId: number;
      currentStatus: LinkedinStatus;
    }
  | {
      status: 'illegal_state';
      contactId: number;
      currentStatus: LinkedinStatus;
    };

export async function approveDm(input: ApproveDmInput): Promise<ApproveDmResult> {
  const contact = await contactRepo.getById(input.contactId);
  if (!contact) {
    return { status: 'contact_not_found', contactId: input.contactId };
  }

  const event = makeEvent(
    'linkedin_dm_approved',
    input.attachResume
      ? { approvedText: input.text, attachResume: true }
      : { approvedText: input.text },
  );

  if (!canApplyLinkedinEvent(contact.linkedinStatus, event)) {
    logger.info(
      { contactId: contact.id, currentStatus: contact.linkedinStatus },
      'approvals: approveDm rejected — illegal transition for current status',
    );
    return {
      status: 'illegal_state',
      contactId: contact.id,
      currentStatus: contact.linkedinStatus,
    };
  }

  const nextStatus = nextLinkedinStatus(contact.linkedinStatus, event);
  if (nextStatus === contact.linkedinStatus) {
    return {
      status: 'already_approved',
      contactId: contact.id,
      currentStatus: contact.linkedinStatus,
    };
  }

  // Order matters: persist the approved text BEFORE the status flips. The
  // send provider only picks up DM_APPROVED contacts, so once the status
  // changes, the draft column must already hold exactly the approved text.
  await contactRepo.updateLinkedinDmDraft(contact.id, input.text);
  await eventRepo.append(contact.id, event);
  await contactRepo.updateLinkedinStatus(contact.id, nextStatus);

  logger.info(
    { contactId: contact.id, from: contact.linkedinStatus, to: nextStatus },
    'approvals: DM approved',
  );
  return {
    status: 'ok',
    contactId: contact.id,
    from: contact.linkedinStatus,
    to: nextStatus,
  };
}
