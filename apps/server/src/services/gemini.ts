/**
 * Gemini client — reply intent classification (design.md § 12, tasks.md § 4.5).
 *
 * One call site for v1: `classifyReply(text)` → `{ sentiment, intent }`.
 * Classification powers the Responses tab's sentiment pills and intent
 * chips (Phase 6); it runs AFTER a reply is already recorded, so a Gemini
 * outage can never block reply detection — per the spec, three attempts
 * with exponential backoff, then the fallback
 * `{ sentiment: 'NEGATIVE', intent: 'unclassified' }` (never throw).
 *
 * Unlike the discovery adapter, classification uses no search grounding,
 * so Gemini's strict-JSON mode (`responseMimeType: application/json`) is
 * available and used; the markdown-fence stripper is kept as defense.
 */

import { z } from 'zod';
import { config } from '../config/index.js';
import { logger } from '../logger.js';

// ─── tunables ────────────────────────────────────────────────────────────────

const GEMINI_BASE_URL =
  'https://generativelanguage.googleapis.com/v1beta/models';
/** Same default the discovery adapter uses (current for new API accounts). */
const DEFAULT_MODEL = 'gemini-3.8-flash';
const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 1_000;
/** Replies are short; cap the input so a pasted novel can't blow the call. */
const MAX_REPLY_CHARS = 4_000;
const MAX_INTENT_CHARS = 120;

/**
 * The classification prompt, versioned (design.md § 12 verbatim). Bump the
 * version when the wording changes so stored labels can be traced to the
 * prompt that produced them.
 */
export const CLASSIFY_PROMPT_VERSION = 'v1';
export const CLASSIFY_PROMPT = `Classify this reply to a referral outreach message. Return strict JSON:
{ "sentiment": "POSITIVE" | "NEGATIVE", "intent": "<short free-form label>" }
Example labels: "Agreed to refer", "Declined due to onsite requirement", "Interview scheduled", "Needs more info".
Reply text:
`;

// ─── result types ────────────────────────────────────────────────────────────

export const ClassificationSchema = z.object({
  sentiment: z.enum(['POSITIVE', 'NEGATIVE']),
  intent: z.string().min(1).max(400),
});

export interface ReplyClassification {
  readonly sentiment: 'POSITIVE' | 'NEGATIVE';
  readonly intent: string;
  /** True when this is the 3-failures fallback, not a real model answer. */
  readonly fallback: boolean;
}

export const FALLBACK_CLASSIFICATION: ReplyClassification = {
  sentiment: 'NEGATIVE',
  intent: 'unclassified',
  fallback: true,
};

// ─── injectable deps (for tests) ─────────────────────────────────────────────

export interface GeminiDeps {
  readonly fetchFn: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly apiKey: string;
  readonly model: string;
}

function defaultDeps(): GeminiDeps {
  return {
    fetchFn: fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    apiKey: config.GEMINI_API_KEY,
    model: DEFAULT_MODEL,
  };
}

// ─── response unwrapping ─────────────────────────────────────────────────────

/** Pull the first candidate's text out of a generateContent response. */
function extractText(body: unknown): string | null {
  const parsed = z
    .object({
      candidates: z
        .array(
          z
            .object({
              content: z
                .object({
                  parts: z
                    .array(z.object({ text: z.string().optional() }).passthrough())
                    .optional(),
                })
                .passthrough()
                .optional(),
            })
            .passthrough(),
        )
        .optional(),
    })
    .passthrough()
    .safeParse(body);
  if (!parsed.success) return null;
  const text = parsed.data.candidates?.[0]?.content?.parts?.[0]?.text;
  return typeof text === 'string' && text.trim().length > 0 ? text : null;
}

/** Strip ```json fences defensively — strict-JSON mode shouldn't emit them,
 *  but a model regression here must not take classification down. */
export function stripFences(text: string): string {
  return text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
}

// ─── the call ────────────────────────────────────────────────────────────────

/**
 * Classify one reply. Never throws: three attempts with exponential
 * backoff, then the spec fallback. The returned `fallback` flag lets
 * callers log/telemeter without treating the fallback as model truth.
 */
export async function classifyReply(
  replyText: string,
  overrides?: Partial<GeminiDeps>,
): Promise<ReplyClassification> {
  const deps: GeminiDeps = { ...defaultDeps(), ...overrides };
  const text = replyText.trim().slice(0, MAX_REPLY_CHARS);
  if (!text) return FALLBACK_CLASSIFICATION;

  const url = `${GEMINI_BASE_URL}/${deps.model}:generateContent?key=${deps.apiKey}`;
  const requestBody = {
    contents: [{ parts: [{ text: CLASSIFY_PROMPT + text }] }],
    generationConfig: {
      temperature: 0,
      responseMimeType: 'application/json',
    },
  };

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await deps.fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      });
      if (!res.ok) {
        throw new Error(`gemini classify: HTTP ${res.status}`);
      }
      const raw = extractText(await res.json());
      if (!raw) throw new Error('gemini classify: empty response');
      const parsed = ClassificationSchema.parse(JSON.parse(stripFences(raw)));
      return {
        sentiment: parsed.sentiment,
        intent: parsed.intent.trim().slice(0, MAX_INTENT_CHARS),
        fallback: false,
      };
    } catch (err) {
      logger.warn(
        { err, attempt, maxAttempts: MAX_ATTEMPTS },
        'gemini classify: attempt failed',
      );
      if (attempt < MAX_ATTEMPTS) {
        await deps.sleep(BACKOFF_BASE_MS * 2 ** (attempt - 1));
      }
    }
  }

  logger.error(
    { promptVersion: CLASSIFY_PROMPT_VERSION },
    'gemini classify: all attempts failed — using spec fallback',
  );
  return FALLBACK_CLASSIFICATION;
}
