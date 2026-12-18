/**
 * DM automation action provider (D11, tasks.md § 8.6 — the send side).
 *
 * Registered with the scheduler AFTER the connect provider. Picks up
 * contacts in `DM_APPROVED` — a status only reachable through an explicit
 * `linkedin_dm_approved { approvedText }` event (the human gate) — and sends
 * the stored draft through the MCP server.
 *
 * D11 invariants enforced here:
 *   - The text sent is `contacts.linkedin_dm_draft`, which the approvals
 *     service overwrote with the EXACT approved text before flipping the
 *     status. Nothing is rendered or edited at send time.
 *   - execute() re-reads the contact first: a skip/un-approve or a manual
 *     send that raced us turns this action into a no-op, never a double DM.
 *   - `sent: true` is the only success signal (the MCP server verifies by
 *     DOM read-back); the send result's thread id is persisted so the reply
 *     poller (§ 8.5) can read the conversation directly.
 *
 * Result → event mapping:
 *   sent                  → linkedin_dm_sent {via, threadId?} → DM_SENT
 *   composer_unavailable  → queue_skipped {kind:'dm', reason} → SKIPPED
 *                           (quick-reply-only InMail thread; can't compose)
 *   composer_occupied     → retriable (a human draft sits in the composer —
 *                           never destroy it; retry on a later tick)
 *   enter_to_send_enabled / send_failed → checkpoint (breaker, with a
 *                           human-readable fix in the paused reason)
 *   outcome_unknown       → breaker; never blind-retried (D11)
 */

import type { AppEvent, LinkedinStatus } from '@hired/types';
import { makeEvent } from '../core/events.js';
import { parseInboxThreadRefs } from '../core/linkedinMcpParsers.js';
import { extractLinkedInSlug } from '../core/linkedinNotificationParser.js';
import {
  canApplyLinkedinEvent,
  nextLinkedinStatus,
} from '../core/stateMachines.js';
import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import * as settingRepo from '../db/repositories/setting.repo.js';
import { logger } from '../logger.js';
import { SETTING_KEYS } from './settingsSeeder.js';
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

export interface DmCandidate {
  readonly id: number;
  readonly name: string;
  readonly linkedinUrl: string | null;
  readonly linkedinStatus: LinkedinStatus;
  readonly linkedinDmDraft: string | null;
}

export interface DmProviderDeps {
  /** Contacts in DM_APPROVED, oldest first. */
  readonly listApproved: () => Promise<readonly DmCandidate[]>;
  readonly getContact: (id: number) => Promise<DmCandidate | null>;
  readonly appendEvent: (contactId: number, event: AppEvent) => Promise<unknown>;
  readonly updateLinkedinStatus: (
    contactId: number,
    status: LinkedinStatus,
  ) => Promise<void>;
  readonly updateLinkedinThreadId: (
    contactId: number,
    threadId: string,
  ) => Promise<void>;
  readonly sendMessage: (
    linkedinUsername: string,
    message: string,
  ) => Promise<MessageResult>;
  /** Was this approval given with "attach resume" ticked? Read from the
   *  latest linkedin_dm_approved event (events are the truth, D3). */
  readonly getAttachRequested: (contactId: number) => Promise<boolean>;
  /** The configured local resume path, or null when unset. */
  readonly getResumePath: () => Promise<string | null>;
  /** Send the resume as a follow-on file message (local MCP extension). */
  readonly sendAttachment: (
    threadId: string,
    filePath: string,
  ) => Promise<MessageResult>;
  /** Resolve the thread id for a just-sent DM from the inbox. LinkedIn's
   *  send result carries no thread id when the message opened a brand-new
   *  conversation from the profile composer (Dec 18 finding: both live
   *  DMs that day), so the attach follow-on needs this fallback. The
   *  inbox is newest-first and we messaged this person seconds ago, so
   *  the first participant-name match is our conversation. */
  readonly resolveThreadId: (
    contactName: string,
  ) => Promise<string | undefined>;
}

function defaultDeps(): DmProviderDeps {
  return {
    listApproved: () => contactRepo.listByLinkedinStatus('DM_APPROVED'),
    getContact: async (id) => {
      const c = await contactRepo.getById(id);
      return c
        ? {
            id: c.id,
            name: c.name,
            linkedinUrl: c.linkedinUrl,
            linkedinStatus: c.linkedinStatus,
            linkedinDmDraft: c.linkedinDmDraft,
          }
        : null;
    },
    appendEvent: (contactId, event) => eventRepo.append(contactId, event),
    updateLinkedinStatus: contactRepo.updateLinkedinStatus,
    updateLinkedinThreadId: contactRepo.updateLinkedinThreadId,
    sendMessage: (linkedinUsername, message) => {
      const mcp = getLinkedInMcp();
      if (!mcp) {
        throw new Error(
          'dm automation: LINKEDIN_MCP_DIR not configured but provider registered',
        );
      }
      return mcp.sendMessage(linkedinUsername, message);
    },
    getAttachRequested: async (contactId) => {
      const events = await eventRepo.listByContactsAndTypes(
        [contactId],
        ['linkedin_dm_approved'],
      );
      const latest = events[events.length - 1];
      return (latest?.payload as { attachResume?: boolean } | undefined)
        ?.attachResume === true;
    },
    getResumePath: async () => {
      const setting = await settingRepo.get(SETTING_KEYS.linkedinResumePath);
      const value = setting?.value.trim();
      return value ? value : null;
    },
    sendAttachment: (threadId, filePath) => {
      const mcp = getLinkedInMcp();
      if (!mcp) {
        throw new Error(
          'dm automation: LINKEDIN_MCP_DIR not configured but provider registered',
        );
      }
      return mcp.sendAttachmentToConversation(threadId, filePath);
    },
    resolveThreadId: async (contactName) => {
      const mcp = getLinkedInMcp();
      if (!mcp) {
        throw new Error(
          'dm automation: LINKEDIN_MCP_DIR not configured but provider registered',
        );
      }
      const inbox = await mcp.getInbox(20);
      const refs = parseInboxThreadRefs(
        (inbox as { references?: unknown }).references,
      );
      const wanted = contactName.trim().toLowerCase();
      for (const ref of refs) {
        // Newest-first: the first thread with this person is the one the
        // DM we just sent lives in (same rule as the poller's pass B).
        if (ref.participantName.toLowerCase() === wanted) return ref.threadId;
      }
      return undefined;
    },
  };
}

// ─── event application (same semantics as the connect provider) ──────────────

async function applyEvent(
  deps: DmProviderDeps,
  contactId: number,
  current: LinkedinStatus,
  event: AppEvent,
): Promise<LinkedinStatus> {
  // The world moving on mid-action (reply raced in, manual mark) is an
  // expected race — logged no-op, never a throw (8.9 drill finding).
  if (!canApplyLinkedinEvent(current, event)) {
    logger.info(
      { contactId, current, eventType: event.type },
      'dm automation: event no longer applicable — skipping append',
    );
    return current;
  }
  const next = nextLinkedinStatus(current, event);
  if (next !== current) {
    await deps.appendEvent(contactId, event);
    await deps.updateLinkedinStatus(contactId, next);
  }
  return next;
}

async function applySkip(
  deps: DmProviderDeps,
  contactId: number,
  reason: string,
): Promise<void> {
  const contact = await deps.getContact(contactId);
  if (!contact) return;
  const event = makeEvent('queue_skipped', {
    kind: 'dm',
    reason,
    via: 'linkedin_mcp',
  });
  if (!canApplyLinkedinEvent(contact.linkedinStatus, event)) {
    logger.info(
      { contactId, currentStatus: contact.linkedinStatus, reason },
      'dm automation: skip not applicable anymore',
    );
    return;
  }
  const next = await applyEvent(deps, contactId, contact.linkedinStatus, event);
  logger.info({ contactId, reason, to: next }, 'dm automation: contact skipped');
}

// ─── the action ──────────────────────────────────────────────────────────────

function makeDmAction(
  deps: DmProviderDeps,
  contactId: number,
  linkedinUsername: string,
): AutomationAction {
  return {
    kind: 'dm',
    contactId,
    async execute(): Promise<ClassifiedOutcome> {
      // Re-read right before sending: an un-approve (skip), a manual send,
      // or a reply may have moved the contact since nextDue().
      const contact = await deps.getContact(contactId);
      if (!contact || contact.linkedinStatus !== 'DM_APPROVED') {
        return {
          outcome: 'already_done',
          reason: `contact no longer DM_APPROVED (now: ${contact?.linkedinStatus ?? 'missing'})`,
        };
      }
      const text = contact.linkedinDmDraft;
      if (!text) {
        // Should be impossible — approval writes the text before the status.
        await applySkip(
          deps,
          contactId,
          'DM_APPROVED without a stored draft — approval invariant violated',
        );
        return {
          outcome: 'skipped_permanent',
          reason: 'approved DM has no stored text',
        };
      }

      const result = await deps.sendMessage(linkedinUsername, text);
      const classified = classifyMessageResult(result);

      // Events are applied against a FRESH read — the send takes tens of
      // seconds and another writer may have advanced the contact meanwhile
      // (8.9 drill finding; see connectAutomation.ts for the full story).
      const fresh = await deps.getContact(contactId);
      const currentStatus = fresh?.linkedinStatus ?? contact.linkedinStatus;

      switch (classified.outcome) {
        case 'ok': {
          let threadId =
            typeof result.thread_id === 'string' && result.thread_id.length > 0
              ? result.thread_id
              : undefined;

          // Resume follow-on (Dec 2026): best-effort, after the text DM is
          // already delivered. A failure here NEVER fails the action (that
          // would risk re-sending the DM) — it is recorded on the event and
          // surfaced in Activity for a manual follow-through.
          let resumeAttached: boolean | undefined;
          let resumeAttachNote: string | undefined;
          if (await deps.getAttachRequested(contactId)) {
            const resumePath = await deps.getResumePath();
            if (resumePath && threadId === undefined) {
              // A DM that opened a brand-new conversation comes back with
              // no thread id — look it up in the inbox we just wrote to.
              try {
                threadId = await deps.resolveThreadId(contact.name);
                if (threadId !== undefined) {
                  await deps.updateLinkedinThreadId(contactId, threadId);
                }
              } catch (err) {
                logger.warn(
                  { contactId, err },
                  'dm automation: inbox lookup for the new thread id failed',
                );
              }
            }
            if (!resumePath) {
              resumeAttached = false;
              resumeAttachNote = 'linkedin.resume_path is not set';
            } else if (threadId === undefined) {
              resumeAttached = false;
              resumeAttachNote =
                'no thread id from the send result or the inbox lookup';
            } else {
              try {
                const attach = await deps.sendAttachment(threadId, resumePath);
                if (attach.sent === true) {
                  resumeAttached = true;
                } else {
                  resumeAttached = false;
                  resumeAttachNote =
                    attach.message ?? attach.status ?? 'attachment not sent';
                }
              } catch (err) {
                resumeAttached = false;
                resumeAttachNote =
                  err instanceof Error ? err.message : String(err);
              }
            }
            if (resumeAttached === false) {
              logger.warn(
                { contactId, threadId: threadId ?? null, note: resumeAttachNote },
                'dm automation: DM sent but the resume attachment did not go — follow through manually',
              );
            }
          }

          const sentEvent = makeEvent('linkedin_dm_sent', {
            via: 'linkedin_mcp',
            ...(threadId !== undefined ? { threadId } : {}),
            ...(resumeAttached !== undefined ? { resumeAttached } : {}),
            ...(resumeAttachNote !== undefined ? { resumeAttachNote } : {}),
          });
          const status = await applyEvent(
            deps,
            contactId,
            currentStatus,
            sentEvent,
          );
          if (threadId !== undefined) {
            // The reply poller reads conversations by thread id — storing it
            // here skips the inbox-enumeration fallback entirely.
            await deps.updateLinkedinThreadId(contactId, threadId);
          }
          logger.info(
            { contactId, threadId: threadId ?? null, to: status },
            'dm automation: DM sent',
          );
          return classified;
        }

        case 'skipped_permanent': {
          await applySkip(deps, contactId, classified.reason);
          return classified;
        }

        default:
          // retriable / checkpoint / outcome_unknown: no events, status
          // unchanged; the scheduler decides (jittered retry vs breaker).
          return classified;
      }
    },
  };
}

// ─── the provider ────────────────────────────────────────────────────────────

/**
 * Build the DM ActionProvider. `index.ts` registers it after the connect
 * provider (connects outrank DMs in the pipeline). Tests inject fake deps.
 */
export function createDmActionProvider(
  overrides?: Partial<DmProviderDeps>,
): ActionProvider {
  const deps: DmProviderDeps = { ...defaultDeps(), ...overrides };

  return {
    kind: 'dm',
    async nextDue(): Promise<AutomationAction | null> {
      const candidates = await deps.listApproved();
      for (const candidate of candidates) {
        const username = candidate.linkedinUrl
          ? extractLinkedInSlug(candidate.linkedinUrl)
          : null;
        if (!username) {
          await applySkip(
            deps,
            candidate.id,
            `no usable LinkedIn username in stored url: ${candidate.linkedinUrl ?? '(none)'}`,
          );
          continue;
        }
        return makeDmAction(deps, candidate.id, username);
      }
      return null;
    },
  };
}
