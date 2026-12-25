/**
 * OpenAI reply classification (Phase 6 amendment, Dec 2026).
 *
 * The user's Gemini free tier 429s most of the time, so OpenAI is the
 * PRIMARY classifier; Gemini stays as the automatic second string (the
 * chain lives in replyClassifier.ts). Same contract as the Gemini client:
 * the shared versioned prompt, Zod-validated result, three attempts with
 * exponential backoff, the flagged fallback returned — never thrown.
 *
 * Uses the Responses API like the discovery adapter, same default model
 * (proven on this account). No tools, so the JSON is asked for in the
 * prompt and parsed defensively (fence stripping) — the pattern already
 * validated against this API elsewhere in the codebase. A classification
 * is a few hundred tokens; cost per reply is negligible.
 */

import { z } from 'zod';
import { config } from '../config/index.js';
import { logger } from '../logger.js';
import {
  CLASSIFY_PROMPT,
  ClassificationSchema,
  FALLBACK_CLASSIFICATION,
  stripFences,
  type ReplyClassification,
} from './gemini.js';

const OPENAI_RESPONSES_URL = 'https://api.openai.com/v1/responses';
/** Same default the discovery adapter uses. */
const DEFAULT_MODEL = 'gpt-5.6-luna';
const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 1_000;
const MAX_REPLY_CHARS = 4_000;
const MAX_INTENT_CHARS = 120;

// ─── injectable deps (for tests) ─────────────────────────────────────────────

export interface OpenAiClassifyDeps {
  readonly fetchFn: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly apiKey: string;
  readonly model: string;
}

function defaultDeps(): OpenAiClassifyDeps {
  return {
    fetchFn: fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    apiKey: config.OPENAI_API_KEY ?? '',
    model: DEFAULT_MODEL,
  };
}

// ─── Responses API text extraction ───────────────────────────────────────────

/** Pull the assistant's output text out of a Responses API payload.
 *  Exported for the nudge drafter, which uses the same API shape. */
export function extractResponseText(body: unknown): string | null {
  const parsed = z
    .object({
      output_text: z.string().optional(),
      output: z
        .array(
          z
            .object({
              type: z.string().optional(),
              content: z
                .array(
                  z
                    .object({
                      type: z.string().optional(),
                      text: z.string().optional(),
                    })
                    .passthrough(),
                )
                .optional(),
            })
            .passthrough(),
        )
        .optional(),
    })
    .passthrough()
    .safeParse(body);
  if (!parsed.success) return null;

  if (parsed.data.output_text && parsed.data.output_text.trim()) {
    return parsed.data.output_text;
  }
  for (const item of parsed.data.output ?? []) {
    for (const part of item.content ?? []) {
      if (typeof part.text === 'string' && part.text.trim()) return part.text;
    }
  }
  return null;
}

// ─── the call ────────────────────────────────────────────────────────────────

export async function classifyReplyOpenAI(
  replyText: string,
  overrides?: Partial<OpenAiClassifyDeps>,
): Promise<ReplyClassification> {
  const deps: OpenAiClassifyDeps = { ...defaultDeps(), ...overrides };
  const text = replyText.trim().slice(0, MAX_REPLY_CHARS);
  if (!text || !deps.apiKey) return FALLBACK_CLASSIFICATION;

  const requestBody = {
    model: deps.model,
    input: [{ role: 'user', content: CLASSIFY_PROMPT + text }],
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
      if (!res.ok) {
        throw new Error(`openai classify: HTTP ${res.status}`);
      }
      const raw = extractResponseText(await res.json());
      if (!raw) throw new Error('openai classify: empty response');
      const parsed = ClassificationSchema.parse(JSON.parse(stripFences(raw)));
      return {
        sentiment: parsed.sentiment,
        intent: parsed.intent.trim().slice(0, MAX_INTENT_CHARS),
        fallback: false,
      };
    } catch (err) {
      logger.warn(
        { err, attempt, maxAttempts: MAX_ATTEMPTS },
        'openai classify: attempt failed',
      );
      if (attempt < MAX_ATTEMPTS) {
        await deps.sleep(BACKOFF_BASE_MS * 2 ** (attempt - 1));
      }
    }
  }

  logger.error('openai classify: all attempts failed — using fallback');
  return FALLBACK_CLASSIFICATION;
}
