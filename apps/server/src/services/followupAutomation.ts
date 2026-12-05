/**
 * Follow-up automation action provider (D11, tasks.md § 8.7 — send side).
 *
 * Registered with the scheduler LAST (connect → dm → followup priority).
 * Picks up DM_SENT contacts whose follow-up lifecycle is 'approved' and
 * sends the approved text through the MCP server:
 *
 *   - With a stored thread id: `reply_to_conversation` — the safe path,
 *     the follow-up lands inside the existing DM thread.
 *   - Without one: `send_message` from the profile (new-thread compose);
 *     the result's thread id is persisted either way when returned.
 *
 * Writes `followup_sent { via: 'linkedin_mcp', threadId? }` on success —
 * the contact's STATUS never changes (stays DM_SENT until a reply), but the
 * event feeds the follow-up daily cap and the My Activity timeline.
 */

import type { AppEvent, LinkedinStatus } from '@hired/types';
import { makeEvent } from '../core/events.js';
import { extractLinkedInSlug } from '../core/linkedinNotificationParser.js';
import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import { logger } from '../logger.js';
import { lifecyclesFor, type FollowupLifecycle } from './followups.js';
import type {
  ActionProvider,
  AutomationAction,
} from './linkedinAutomation.js';
import {
  classifyMessageResult,
  getLinkedInMcp,
  type ClassifiedOutcome,
  type MessageResult,
} from './linkedinMcp.js';

// ─── injectable dependencies ─────────────────────────────────────────────────

export interface FollowupCandidate {
  readonly id: number;
  readonly linkedinUrl: string | null;
  readonly linkedinStatus: LinkedinStatus;
  readonly linkedinThreadId: string | null;
}

export interface FollowupProviderDeps {
  /** DM_SENT contacts, oldest first. */
  readonly listDmSent: () => Promise<readonly FollowupCandidate[]>;
  readonly getContact: (id: number) => Promise<FollowupCandidate | null>;
  readonly getLifecycles: (
    contactIds: readonly number[],
  ) => Promise<Map<number, FollowupLifecycle>>;
  readonly appendEvent: (contactId: number, event: AppEvent) => Promise<unknown>;
  readonly updateLinkedinThreadId: (
    contactId: number,
    threadId: string,
  ) => Promise<void>;
  readonly replyToConversation: (
    threadId: string,
    message: string,
  ) => Promise<MessageResult>;
  readonly sendMessage: (
    linkedinUsername: string,
    message: string,
  ) => Promise<MessageResult>;
}

function mcpOrThrow() {
  const mcp = getLinkedInMcp();
  if (!mcp) {
    throw new Error(
      'followup automation: LINKEDIN_MCP_DIR not configured but provider registered',
    );
  }
  return mcp;
}

function defaultDeps(): FollowupProviderDeps {
  return {
    listDmSent: () => contactRepo.listByLinkedinStatus('DM_SENT'),
    getContact: async (id) => {
      const c = await contactRepo.getById(id);
      return c
        ? {
            id: c.id,
            linkedinUrl: c.linkedinUrl,
            linkedinStatus: c.linkedinStatus,
            linkedinThreadId: c.linkedinThreadId,
          }
        : null;
    },
    getLifecycles: lifecyclesFor,
    appendEvent: (contactId, event) => eventRepo.append(contactId, event),
    updateLinkedinThreadId: contactRepo.updateLinkedinThreadId,
    replyToConversation: (threadId, message) =>
      mcpOrThrow().replyToConversation(threadId, message),
    sendMessage: (linkedinUsername, message) =>
      mcpOrThrow().sendMessage(linkedinUsername, message),
  };
}

// ─── the action ──────────────────────────────────────────────────────────────

function makeFollowupAction(
  deps: FollowupProviderDeps,
  contactId: number,
): AutomationAction {
  return {
    kind: 'followup',
    contactId,
    async execute(): Promise<ClassifiedOutcome> {
      // Re-read contact AND lifecycle: a dismissal, a reply, or a prior
      // send must turn this into a no-op.
      const contact = await deps.getContact(contactId);
      if (!contact || contact.linkedinStatus !== 'DM_SENT') {
        return {
          outcome: 'already_done',
          reason: `contact no longer DM_SENT (now: ${contact?.linkedinStatus ?? 'missing'})`,
        };
      }
      const lifecycle = (await deps.getLifecycles([contactId])).get(contactId);
      if (!lifecycle || lifecycle.state !== 'approved') {
        return {
          outcome: 'already_done',
          reason: `follow-up no longer approved (lifecycle: ${lifecycle?.state ?? 'unknown'})`,
        };
      }
      const text = lifecycle.approvedText;
      if (!text) {
        await deps.appendEvent(
          contactId,
          makeEvent('queue_skipped', {
            kind: 'followup',
            reason: 'approved follow-up has no stored text — approval invariant violated',
            via: 'linkedin_mcp',
          }),
        );
        return {
          outcome: 'skipped_permanent',
          reason: 'approved follow-up has no stored text',
        };
      }

      // Prefer the thread (keeps the follow-up in the same conversation).
      let result: MessageResult;
      if (contact.linkedinThreadId) {
        result = await deps.replyToConversation(contact.linkedinThreadId, text);
      } else {
        const username = contact.linkedinUrl
          ? extractLinkedInSlug(contact.linkedinUrl)
          : null;
        if (!username) {
          await deps.appendEvent(
            contactId,
            makeEvent('queue_skipped', {
              kind: 'followup',
              reason: 'no thread id and no usable LinkedIn username',
              via: 'linkedin_mcp',
            }),
          );
          return {
            outcome: 'skipped_permanent',
            reason: 'no thread id and no usable LinkedIn username',
          };
        }
        result = await deps.sendMessage(username, text);
      }

      const classified = classifyMessageResult(result);
      switch (classified.outcome) {
        case 'ok': {
          const threadId =
            typeof result.thread_id === 'string' && result.thread_id.length > 0
              ? result.thread_id
              : undefined;
          await deps.appendEvent(
            contactId,
            makeEvent(
              'followup_sent',
              threadId !== undefined
                ? { via: 'linkedin_mcp', threadId }
                : { via: 'linkedin_mcp' },
            ),
          );
          if (threadId !== undefined && threadId !== contact.linkedinThreadId) {
            await deps.updateLinkedinThreadId(contactId, threadId);
          }
          logger.info(
            { contactId, threadId: threadId ?? contact.linkedinThreadId },
            'followup automation: follow-up sent',
          );
          return classified;
        }

        case 'skipped_permanent': {
          await deps.appendEvent(
            contactId,
            makeEvent('queue_skipped', {
              kind: 'followup',
              reason: classified.reason,
              via: 'linkedin_mcp',
            }),
          );
          logger.info(
            { contactId, reason: classified.reason },
            'followup automation: follow-up skipped permanently',
          );
          return classified;
        }

        default:
          // retriable / checkpoint / outcome_unknown — scheduler's call.
          return classified;
      }
    },
  };
}

// ─── the provider ────────────────────────────────────────────────────────────

export function createFollowupActionProvider(
  overrides?: Partial<FollowupProviderDeps>,
): ActionProvider {
  const deps: FollowupProviderDeps = { ...defaultDeps(), ...overrides };

  return {
    kind: 'followup',
    async nextDue(): Promise<AutomationAction | null> {
      const dmSent = await deps.listDmSent();
      if (dmSent.length === 0) return null;
      const lifecycles = await deps.getLifecycles(dmSent.map((c) => c.id));
      for (const candidate of dmSent) {
        if (lifecycles.get(candidate.id)?.state === 'approved') {
          return makeFollowupAction(deps, candidate.id);
        }
      }
      return null;
    },
  };
}
