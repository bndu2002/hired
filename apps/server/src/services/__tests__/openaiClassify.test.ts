/**
 * OpenAI classifier tests (Phase 6 amendment) + the provider chain:
 * OpenAI primary, Gemini second string, Gemini-only without a key.
 */

import { describe, expect, it } from 'vitest';
import { FALLBACK_CLASSIFICATION } from '../gemini.js';
import {
  classifyReplyOpenAI,
  type OpenAiClassifyDeps,
} from '../openaiClassify.js';
import { classifyWithProviders } from '../replyClassifier.js';

// ─── fixtures ───────────────────────────────────────────────────────────────

function responsesApiAnswer(text: string): Response {
  return new Response(
    JSON.stringify({
      output: [
        { type: 'message', content: [{ type: 'output_text', text }] },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function makeDeps(responses: Array<Response | Error>) {
  const calls = { count: 0, sleeps: [] as number[] };
  const deps: Partial<OpenAiClassifyDeps> = {
    apiKey: 'test-key',
    model: 'test-model',
    sleep: async (ms) => {
      calls.sleeps.push(ms);
    },
    fetchFn: (async () => {
      const next = responses[Math.min(calls.count, responses.length - 1)];
      calls.count += 1;
      if (next instanceof Error) throw next;
      return next;
    }) as typeof fetch,
  };
  return { deps, calls };
}

const GOOD = '{"sentiment": "POSITIVE", "intent": "Asked for resume"}';

const POSITIVE = {
  sentiment: 'POSITIVE' as const,
  intent: 'Agreed to refer',
  fallback: false,
};

// ─── openai client ──────────────────────────────────────────────────────────

describe('classifyReplyOpenAI', () => {
  it('parses a Responses API answer', async () => {
    const { deps } = makeDeps([responsesApiAnswer(GOOD)]);

    const result = await classifyReplyOpenAI('can you send your resume?', deps);

    expect(result).toEqual({
      sentiment: 'POSITIVE',
      intent: 'Asked for resume',
      fallback: false,
    });
  });

  it('handles the flat output_text shape and fenced JSON', async () => {
    const { deps } = makeDeps([
      new Response(JSON.stringify({ output_text: '```json\n' + GOOD + '\n```' }), {
        status: 200,
      }),
    ]);

    expect((await classifyReplyOpenAI('text', deps)).fallback).toBe(false);
  });

  it('retries on 429 and succeeds', async () => {
    const { deps, calls } = makeDeps([
      new Response('rate limited', { status: 429 }),
      responsesApiAnswer(GOOD),
    ]);

    const result = await classifyReplyOpenAI('text', deps);

    expect(result.fallback).toBe(false);
    expect(calls.count).toBe(2);
    expect(calls.sleeps).toEqual([1000]);
  });

  it('three failures → flagged fallback', async () => {
    const { deps, calls } = makeDeps([new Response('down', { status: 500 })]);

    expect(await classifyReplyOpenAI('text', deps)).toEqual(
      FALLBACK_CLASSIFICATION,
    );
    expect(calls.count).toBe(3);
  });

  it('missing API key → immediate fallback, no network', async () => {
    const { deps, calls } = makeDeps([responsesApiAnswer(GOOD)]);

    const result = await classifyReplyOpenAI('text', { ...deps, apiKey: '' });

    expect(result.fallback).toBe(true);
    expect(calls.count).toBe(0);
  });
});

// ─── provider chain ─────────────────────────────────────────────────────────

describe('classifyWithProviders', () => {
  it('OpenAI answers → Gemini never called', async () => {
    let geminiCalls = 0;
    const result = await classifyWithProviders('text', {
      hasOpenAiKey: true,
      openai: async () => POSITIVE,
      gemini: async () => {
        geminiCalls += 1;
        return FALLBACK_CLASSIFICATION;
      },
    });

    expect(result).toEqual(POSITIVE);
    expect(geminiCalls).toBe(0);
  });

  it('OpenAI exhausts retries → Gemini is the second string', async () => {
    const result = await classifyWithProviders('text', {
      hasOpenAiKey: true,
      openai: async () => FALLBACK_CLASSIFICATION,
      gemini: async () => POSITIVE,
    });

    expect(result).toEqual(POSITIVE);
  });

  it('no OpenAI key → Gemini alone', async () => {
    let openaiCalls = 0;
    const result = await classifyWithProviders('text', {
      hasOpenAiKey: false,
      openai: async () => {
        openaiCalls += 1;
        return POSITIVE;
      },
      gemini: async () => POSITIVE,
    });

    expect(result).toEqual(POSITIVE);
    expect(openaiCalls).toBe(0);
  });

  it('both providers down → the flagged fallback (never persisted upstream)', async () => {
    const result = await classifyWithProviders('text', {
      hasOpenAiKey: true,
      openai: async () => FALLBACK_CLASSIFICATION,
      gemini: async () => FALLBACK_CLASSIFICATION,
    });

    expect(result.fallback).toBe(true);
  });
});
