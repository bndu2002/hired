/**
 * Assisted replies (Phase 9, built Dec 25 2026 — owner-parked since Dec 5,
 * "address once real responses start flowing"; they are).
 *
 * The reply box on a Responses card: SHE authors the exact text, the agent
 * only delivers it into the stored thread via `reply_to_conversation`.
 * Deliberately NOT auto-reply — a canned answer to an engaged human is
 * where automation reads as a bot.
 *
 * Rules:
 * - REPLIED contacts with a stored thread id only (the Responses surface).
 * - Never counts toward any cap — caps pace cold outreach, not her own
 *   conversations — but the kill switch is respected: a tripped breaker
 *   usually means a LinkedIn login wall, and sending into one just fails
 *   confusingly. Checkpoint-classed failures trip the breaker like every
 *   other send path.
 * - On success: `assisted_reply_sent` for the audit trail + timeline, then
 *   a best-effort thread re-read so the Responses view shows the message
 *   immediately instead of waiting for the next watch cycle.
 */

import { getSection } from '../core/linkedinMcpParsers.js';
import { makeEvent } from '../core/events.js';
import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import * as settingRepo from '../db/repositories/setting.repo.js';
import { logger } from '../logger.js';
import { automationScheduler } from './linkedinAutomation.js';
import {
  classifyMessageResult,
  classifyToolError,
  getLinkedInMcp,
  LinkedInMcpUnavailableError,
} from './linkedinMcp.js';
import { SETTING_KEYS } from './settingsSeeder.js';

/** Thread snapshots are event payload — same cap the poller uses. */
const SNAPSHOT_MAX_CHARS = 20_000;

export type AssistedReplyResult =
  | { status: 'sent'; contactId: number; threadId: string }
  | { status: 'contact_not_found'; contactId: number }
  | { status: 'illegal_state'; contactId: number; reason: string }
  | { status: 'automation_paused'; contactId: number; reason: string }
  | { status: 'send_failed'; contactId: number; reason: string };

export async function sendAssistedReply(input: {
  contactId: number;
  text: string;
}): Promise<AssistedReplyResult> {
  const { contactId } = input;
  const text = input.text.trim();
  if (!text) {
    return { status: 'illegal_state', contactId, reason: 'empty message text' };
  }

  const contact = await contactRepo.getById(contactId);
  if (!contact) return { status: 'contact_not_found', contactId };
  if (contact.linkedinStatus !== 'REPLIED') {
    return {
      status: 'illegal_state',
      contactId,
      reason: `contact is ${contact.linkedinStatus}, not REPLIED`,
    };
  }
  const threadId = contact.linkedinThreadId;
  if (!threadId) {
    return {
      status: 'illegal_state',
      contactId,
      reason: 'no thread id stored for this conversation',
    };
  }

  // Kill-switch check: paused usually means a LinkedIn login wall — the
  // send would hit the same wall. Surface the stored reason instead.
  const enabled =
    (await settingRepo.get(SETTING_KEYS.linkedinAutomationEnabled))?.value ===
    'true';
  if (!enabled) {
    const reason =
      (await settingRepo.get(SETTING_KEYS.linkedinAutomationPausedReason))
        ?.value || 'automation is paused';
    return { status: 'automation_paused', contactId, reason };
  }

  const mcp = getLinkedInMcp();
  if (!mcp) {
    return {
      status: 'send_failed',
      contactId,
      reason: 'LinkedIn agent not configured',
    };
  }

  try {
    const result = await mcp.replyToConversation(threadId, text);
    const classified = classifyMessageResult(result);
    if (classified.outcome !== 'ok') {
      if (classified.outcome === 'checkpoint') {
        await automationScheduler.tripBreaker(
          `assisted reply (contact ${contactId}): [checkpoint] ${classified.reason}`,
        );
      }
      return { status: 'send_failed', contactId, reason: classified.reason };
    }
  } catch (err) {
    if (err instanceof LinkedInMcpUnavailableError) {
      return {
        status: 'send_failed',
        contactId,
        reason: 'LinkedIn agent is restarting — try again in a minute',
      };
    }
    const classified = classifyToolError(err);
    if (classified.outcome === 'checkpoint') {
      await automationScheduler.tripBreaker(
        `assisted reply (contact ${contactId}): [checkpoint] ${classified.reason}`,
      );
    }
    return { status: 'send_failed', contactId, reason: classified.reason };
  }

  await eventRepo.append(
    contactId,
    makeEvent('assisted_reply_sent', {
      via: 'linkedin_mcp',
      threadId,
      text,
    }),
  );
  logger.info({ contactId, threadId }, 'assisted reply: sent into thread');

  // Best-effort immediate refresh so the Responses view shows her message
  // now rather than on the next watch cycle. A failure here is harmless —
  // the watch pass heals it.
  try {
    const conv = await mcp.getConversation({ threadId });
    const textNow = getSection(conv, 'conversation');
    if (textNow) {
      await eventRepo.append(
        contactId,
        makeEvent('thread_snapshot_updated', {
          threadId,
          threadSnapshot: textNow.slice(0, SNAPSHOT_MAX_CHARS),
        }),
      );
    }
  } catch (err) {
    logger.warn(
      { err, contactId },
      'assisted reply: post-send snapshot refresh failed (watch pass will heal)',
    );
  }

  return { status: 'sent', contactId, threadId };
}
