/**
 * Reply suggestion (Phase 9's "LLM pre-fill", Dec 25 2026 — her OK given).
 *
 * On-demand only: the Suggest button on a Responses card asks for ONE draft
 * of the next reply, generated from the stored thread. It lands in the
 * editable composer — a suggestion, not an action: no event, no send, no
 * cap. The human gate (her, editing and pressing Send) stays exactly where
 * it was.
 *
 * Guardrails mirror the nudge drafter: no invented facts about Vandana, no
 * links, short; implausible output is rejected (fail-closed null → the UI
 * says "couldn't draft one", never a guess).
 */

import { config } from '../config/index.js';
import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import * as jobRepo from '../db/repositories/job.repo.js';
import * as runRepo from '../db/repositories/run.repo.js';
import { logger } from '../logger.js';
import { extractResponseText } from './openaiClassify.js';

const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';
const DEFAULT_MODEL = 'gpt-5.6-luna';
const MAX_THREAD_CHARS = 6_000;
const MAX_SUGGESTION_CHARS = 700;

export type SuggestReplyResult =
  | { status: 'ok'; contactId: number; suggestion: string }
  | { status: 'contact_not_found'; contactId: number }
  | { status: 'illegal_state'; contactId: number; reason: string }
  | { status: 'unavailable'; contactId: number; reason: string };

function buildPrompt(input: {
  contactName: string;
  jobTitle: string;
  companyName: string;
  threadText: string;
}): string {
  return `You draft a LinkedIn reply on behalf of Vandana, a job seeker.

Context: Vandana is talking to ${input.contactName} about the "${input.jobTitle}" role at ${input.companyName}. Draft her NEXT message in this conversation.

Conversation so far (oldest first):
${input.threadText.slice(-MAX_THREAD_CHARS)}

Rules:
- Respond to what ${input.contactName} actually said last — answer their question, thank them, or provide what they asked for.
- Never invent facts about Vandana, her experience, or availability that are not already in the conversation. If they asked for something you can't know (a document, a time), have her offer to share/confirm it rather than stating specifics.
- Warm, concise, professional. Under 70 words. No links. At most one emoji.
- Plain message text only — no quotes around it, no explanation, no signature line.`;
}

function sanityCheck(draft: string): string | null {
  const text = draft.trim().replace(/^["']|["']$/g, '').trim();
  if (!text) return null;
  if (text.length > MAX_SUGGESTION_CHARS) return null;
  if (/https?:\/\//i.test(text)) return null;
  return text;
}

export interface SuggestDeps {
  readonly fetchFn: typeof fetch;
  readonly apiKey: string;
  readonly model: string;
}

function defaultDeps(): SuggestDeps {
  return {
    fetchFn: fetch,
    apiKey: config.OPENAI_API_KEY ?? '',
    model: DEFAULT_MODEL,
  };
}

export async function suggestReply(
  contactId: number,
  overrides?: Partial<SuggestDeps>,
): Promise<SuggestReplyResult> {
  const deps: SuggestDeps = { ...defaultDeps(), ...overrides };

  const contact = await contactRepo.getById(contactId);
  if (!contact) return { status: 'contact_not_found', contactId };
  if (contact.linkedinStatus !== 'REPLIED') {
    return {
      status: 'illegal_state',
      contactId,
      reason: `contact is ${contact.linkedinStatus}, not REPLIED`,
    };
  }

  // Latest stored thread view: reply_received snapshots, refreshed by the
  // watch pass and post-send re-reads.
  const events = await eventRepo.listByContactsAndTypes(
    [contactId],
    ['reply_received', 'thread_snapshot_updated'],
  );
  let threadText = '';
  for (const e of events) {
    const p = e.payload as { threadSnapshot?: string };
    if (typeof p.threadSnapshot === 'string' && p.threadSnapshot) {
      threadText = p.threadSnapshot;
    }
  }
  if (!threadText) {
    return {
      status: 'illegal_state',
      contactId,
      reason: 'no stored conversation to draft from',
    };
  }

  const run = await runRepo.getRunById(contact.runId);
  const job = run ? await jobRepo.getJobById(run.jobId) : null;
  if (!job) {
    return { status: 'illegal_state', contactId, reason: 'job context missing' };
  }
  if (!deps.apiKey) {
    return {
      status: 'unavailable',
      contactId,
      reason: 'no OpenAI key configured',
    };
  }

  try {
    const res = await deps.fetchFn(OPENAI_RESPONSES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${deps.apiKey}`,
      },
      body: JSON.stringify({
        model: deps.model,
        input: [
          {
            role: 'user',
            content: buildPrompt({
              contactName: contact.name,
              jobTitle: job.jobTitle,
              companyName: job.companyName,
              threadText,
            }),
          },
        ],
      }),
    });
    if (!res.ok) throw new Error(`suggest reply: HTTP ${res.status}`);
    const raw = extractResponseText(await res.json());
    const checked = raw ? sanityCheck(raw) : null;
    if (!checked) throw new Error('suggest reply: implausible draft rejected');
    return { status: 'ok', contactId, suggestion: checked };
  } catch (err) {
    logger.warn({ err, contactId }, 'suggest reply: drafting failed');
    return {
      status: 'unavailable',
      contactId,
      reason: 'could not draft a suggestion right now',
    };
  }
}
