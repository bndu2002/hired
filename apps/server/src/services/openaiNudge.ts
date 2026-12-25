/**
 * Contextual-nudge drafting (Dec 25 2026 — the Ganesh lane).
 *
 * A watched REPLIED conversation stalled after a positive reply. A generic
 * template would ignore what the contact actually said ("I'll update you
 * after the holidays"), so the nudge is drafted BY THE LLM from the thread
 * itself — then goes through the same human gate as every message-bearing
 * send. Nothing LLM-written ever dispatches without her explicit approval
 * of the exact text.
 *
 * Fail-closed: no API key, API failure, or an implausible draft (too long,
 * contains a URL) → null, the detector skips and retries next cycle.
 * Nothing is ever guessed or templated here.
 */

import { config } from '../config/index.js';
import { logger } from '../logger.js';
import { extractResponseText } from './openaiClassify.js';

const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';
/** Same default model as discovery + classification (proven on this account). */
const DEFAULT_MODEL = 'gpt-5.6-luna';
const MAX_ATTEMPTS = 2;
const BACKOFF_BASE_MS = 1_000;
const MAX_THREAD_CHARS = 6_000;
/** A nudge is one or two short sentences; anything longer is rejected. */
const MAX_NUDGE_CHARS = 350;

export interface NudgeDraftInput {
  readonly contactName: string;
  readonly jobTitle: string;
  readonly companyName: string;
  /** Their last message — what the nudge must acknowledge. */
  readonly lastInboundSnippet: string;
  /** Cleaned thread text (both sides), newest last. */
  readonly threadText: string;
}

export interface OpenAiNudgeDeps {
  readonly fetchFn: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly apiKey: string;
  readonly model: string;
}

function defaultDeps(): OpenAiNudgeDeps {
  return {
    fetchFn: fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    apiKey: config.OPENAI_API_KEY ?? '',
    model: DEFAULT_MODEL,
  };
}

function buildPrompt(input: NudgeDraftInput): string {
  return `You write a short LinkedIn message on behalf of Vandana, a job seeker.

Context: Vandana asked ${input.contactName} about the "${input.jobTitle}" role at ${input.companyName}. ${input.contactName} replied, but the conversation has gone quiet for several days. Their last message was:
"${input.lastInboundSnippet}"

Recent conversation (oldest first):
${input.threadText.slice(-MAX_THREAD_CHARS)}

Write Vandana's gentle nudge message.

Rules:
- At most 2 short sentences (under 40 words total).
- Acknowledge what ${input.contactName} last said — never a generic "any update?".
- Warm, zero pressure, no guilt.
- No links. No new claims about Vandana. No promises. No emojis beyond at most one.
- Plain message text only — no quotes around it, no explanation, no signature line.`;
}

/** A plausibility gate, not a quality gate — the human gate judges quality. */
function sanityCheck(draft: string): string | null {
  const text = draft.trim().replace(/^["']|["']$/g, '').trim();
  if (!text) return null;
  if (text.length > MAX_NUDGE_CHARS) return null;
  if (/https?:\/\//i.test(text)) return null;
  if (/\n\n/.test(text)) return null; // multi-paragraph = not a nudge
  return text;
}

/** Draft a contextual nudge. Null means "couldn't, skip this cycle". */
export async function generateNudgeOpenAI(
  input: NudgeDraftInput,
  overrides?: Partial<OpenAiNudgeDeps>,
): Promise<string | null> {
  const deps: OpenAiNudgeDeps = { ...defaultDeps(), ...overrides };
  if (!deps.apiKey) {
    logger.warn('nudge draft: no OpenAI key configured — skipping');
    return null;
  }

  const requestBody = {
    model: deps.model,
    input: [{ role: 'user', content: buildPrompt(input) }],
  };

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await deps.fetchFn(OPENAI_RESPONSES_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${deps.apiKey}`,
        },
        body: JSON.stringify(requestBody),
      });
      if (!res.ok) throw new Error(`nudge draft: HTTP ${res.status}`);
      const raw = extractResponseText(await res.json());
      if (!raw) throw new Error('nudge draft: empty response');
      const checked = sanityCheck(raw);
      if (!checked) throw new Error('nudge draft: implausible draft rejected');
      return checked;
    } catch (err) {
      logger.warn(
        { err, attempt, maxAttempts: MAX_ATTEMPTS },
        'nudge draft: attempt failed',
      );
      if (attempt < MAX_ATTEMPTS) {
        await deps.sleep(BACKOFF_BASE_MS * 2 ** (attempt - 1));
      }
    }
  }
  return null;
}
