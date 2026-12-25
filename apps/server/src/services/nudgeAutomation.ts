/**
 * Conversation-nudge action provider (Dec 25 2026 — send side).
 *
 * Registered with the scheduler AFTER the follow-up provider and with the
 * same kind ('followup'), so nudges share the follow-up daily cap, window
 * and jitter — one budget for every "bump a silent thread" message. Picks
 * up REPLIED contacts whose nudge lifecycle is 'approved' and replies into
 * the stored thread (`reply_to_conversation` only — a nudge always has a
 * thread; there is no profile-compose fallback by design).
 *
 * Writes `nudge_sent { via: 'linkedin_mcp', threadId }` on success. The
 * contact's STATUS never changes (stays REPLIED); the event feeds the cap
 * and ends the current stall's lifecycle.
 */

import type { AppEvent, LinkedinStatus } from '@hired/types';
import { makeEvent } from '../core/events.js';
import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import { logger } from '../logger.js';
import { listNudgeQueue } from './conversationNudge.js';
import type { ActionProvider, AutomationAction } from './linkedinAutomation.js';
import {
  classifyMessageResult,
  getLinkedInMcp,
  type ClassifiedOutcome,
  type MessageResult,
} from './linkedinMcp.js';

// ─── injectable dependencies ─────────────────────────────────────────────────

export interface NudgeProviderDeps {
  /** Approved nudges, oldest contact first. */
  readonly listApprovedNudges: () => Promise<
    readonly { contactId: number; draft: string }[]
  >;
  readonly getContact: (id: number) => Promise<{
    id: number;
    linkedinStatus: LinkedinStatus;
    linkedinThreadId: string | null;
  } | null>;
  /** Re-read the approved text at execute time (approval may have moved). */
  readonly getApprovedText: (contactId: number) => Promise<string | null>;
  readonly appendEvent: (contactId: number, event: AppEvent) => Promise<unknown>;
  readonly replyToConversation: (
    threadId: string,
    message: string,
  ) => Promise<MessageResult>;
}

function mcpOrThrow() {
  const mcp = getLinkedInMcp();
  if (!mcp) {
    throw new Error(
      'nudge automation: LINKEDIN_MCP_DIR not configured but provider registered',
    );
  }
  return mcp;
}

function defaultDeps(): NudgeProviderDeps {
  return {
    listApprovedNudges: async () => {
      const { approved } = await listNudgeQueue();
      return approved.map((n) => ({ contactId: n.contactId, draft: n.draft }));
    },
    getContact: async (id) => {
      const c = await contactRepo.getById(id);
      return c
        ? {
            id: c.id,
            linkedinStatus: c.linkedinStatus,
            linkedinThreadId: c.linkedinThreadId,
          }
        : null;
    },
    getApprovedText: async (contactId) => {
      const { approved } = await listNudgeQueue();
      return approved.find((n) => n.contactId === contactId)?.draft ?? null;
    },
    appendEvent: (contactId, event) => eventRepo.append(contactId, event),
    replyToConversation: (threadId, message) =>
      mcpOrThrow().replyToConversation(threadId, message),
  };
}

// ─── the action ──────────────────────────────────────────────────────────────

function makeNudgeAction(
  deps: NudgeProviderDeps,
  contactId: number,
): AutomationAction {
  return {
    kind: 'followup', // shares the follow-up cap/window/jitter on purpose
    contactId,
    async execute(): Promise<ClassifiedOutcome> {
      // Re-read everything: a dismissal, a fresh reply, or a prior send
      // between nextDue and execute must turn this into a no-op.
      const contact = await deps.getContact(contactId);
      if (!contact || contact.linkedinStatus !== 'REPLIED') {
        return {
          outcome: 'already_done',
          reason: `contact no longer REPLIED (now: ${contact?.linkedinStatus ?? 'missing'})`,
        };
      }
      const text = await deps.getApprovedText(contactId);
      if (!text) {
        return {
          outcome: 'already_done',
          reason: 'nudge no longer approved (dismissed, sent, or new reply arrived)',
        };
      }
      if (!contact.linkedinThreadId) {
        await deps.appendEvent(
          contactId,
          makeEvent('queue_skipped', {
            kind: 'nudge',
            reason: 'no thread id stored — nudges only reply into threads',
            via: 'linkedin_mcp',
          }),
        );
        return {
          outcome: 'skipped_permanent',
          reason: 'no thread id stored for a nudge send',
        };
      }

      const result = await deps.replyToConversation(
        contact.linkedinThreadId,
        text,
      );
      const classified = classifyMessageResult(result);
      switch (classified.outcome) {
        case 'ok':
          await deps.appendEvent(
            contactId,
            makeEvent('nudge_sent', {
              via: 'linkedin_mcp',
              threadId: contact.linkedinThreadId,
            }),
          );
          logger.info(
            { contactId, threadId: contact.linkedinThreadId },
            'nudge automation: contextual nudge sent',
          );
          return classified;

        case 'skipped_permanent':
          await deps.appendEvent(
            contactId,
            makeEvent('queue_skipped', {
              kind: 'nudge',
              reason: classified.reason,
              via: 'linkedin_mcp',
            }),
          );
          logger.warn(
            { contactId, reason: classified.reason },
            'nudge automation: nudge skipped permanently',
          );
          return classified;

        default:
          // retriable / checkpoint / outcome_unknown — scheduler's call.
          return classified;
      }
    },
  };
}

// ─── the provider ────────────────────────────────────────────────────────────

export function createNudgeActionProvider(
  overrides?: Partial<NudgeProviderDeps>,
): ActionProvider {
  const deps: NudgeProviderDeps = { ...defaultDeps(), ...overrides };

  return {
    kind: 'followup',
    async nextDue(): Promise<AutomationAction | null> {
      const approved = await deps.listApprovedNudges();
      const first = approved[0];
      return first ? makeNudgeAction(deps, first.contactId) : null;
    },
  };
}
