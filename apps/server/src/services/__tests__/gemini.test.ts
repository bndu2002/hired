/**
 * Gemini reply-classification client tests (Phase 6 / spec § 4.5).
 * Injected fetch + instant sleep — no network, no real key.
 */

import { describe, expect, it } from 'vitest';
import {
  classifyReply,
  FALLBACK_CLASSIFICATION,
  type GeminiDeps,
} from '../gemini.js';

// ─── fixture ────────────────────────────────────────────────────────────────

function geminiResponse(text: string): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text }] } }],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function makeDeps(
  responses: Array<Response | Error>,
): { deps: Partial<GeminiDeps>; calls: { count: number; sleeps: number[] } } {
  const calls = { count: 0, sleeps: [] as number[] };
  return {
    calls,
    deps: {
      apiKey: 'test-key',
      model: 'gemini-test',
      sleep: async (ms) => {
        calls.sleeps.push(ms);
      },
      fetchFn: (async () => {
        const next = responses[Math.min(calls.count, responses.length - 1)];
        calls.count += 1;
        if (next instanceof Error) throw next;
        return next;
      }) as typeof fetch,
    },
  };
}

const GOOD_JSON = '{"sentiment": "POSITIVE", "intent": "Agreed to refer"}';

// ─── tests ──────────────────────────────────────────────────────────────────

describe('classifyReply', () => {
  it('parses a clean strict-JSON answer', async () => {
    const { deps, calls } = makeDeps([geminiResponse(GOOD_JSON)]);

    const result = await classifyReply('Sure, happy to refer you!', deps);

    expect(result).toEqual({
      sentiment: 'POSITIVE',
      intent: 'Agreed to refer',
      fallback: false,
    });
    expect(calls.count).toBe(1);
  });

  it('strips markdown fences defensively', async () => {
    const { deps } = makeDeps([
      geminiResponse('```json\n{"sentiment":"NEGATIVE","intent":"Not hiring"}\n```'),
    ]);

    const result = await classifyReply('sorry we are not hiring', deps);

    expect(result.sentiment).toBe('NEGATIVE');
    expect(result.intent).toBe('Not hiring');
  });

  it('retries with backoff on HTTP failure, then succeeds', async () => {
    const { deps, calls } = makeDeps([
      new Response('quota', { status: 429 }),
      geminiResponse(GOOD_JSON),
    ]);

    const result = await classifyReply('text', deps);

    expect(result.fallback).toBe(false);
    expect(calls.count).toBe(2);
    expect(calls.sleeps).toEqual([1000]); // exponential base
  });

  it('three failures → the spec fallback, flagged as such', async () => {
    const { deps, calls } = makeDeps([new Response('down', { status: 500 })]);

    const result = await classifyReply('text', deps);

    expect(result).toEqual(FALLBACK_CLASSIFICATION);
    expect(result.fallback).toBe(true);
    expect(calls.count).toBe(3);
    expect(calls.sleeps).toEqual([1000, 2000]);
  });

  it('invalid sentiment value from the model → retried, then fallback', async () => {
    const { deps, calls } = makeDeps([
      geminiResponse('{"sentiment":"MAYBE","intent":"hmm"}'),
    ]);

    const result = await classifyReply('text', deps);

    expect(result.fallback).toBe(true);
    expect(calls.count).toBe(3);
  });

  it('network throw is retried like any failure', async () => {
    const { deps } = makeDeps([
      new Error('fetch failed'),
      geminiResponse(GOOD_JSON),
    ]);

    expect((await classifyReply('text', deps)).fallback).toBe(false);
  });

  it('empty input never calls the API', async () => {
    const { deps, calls } = makeDeps([geminiResponse(GOOD_JSON)]);

    const result = await classifyReply('   ', deps);

    expect(result.fallback).toBe(true);
    expect(calls.count).toBe(0);
  });

  it('overlong intent labels are clamped', async () => {
    const { deps } = makeDeps([
      geminiResponse(
        JSON.stringify({ sentiment: 'POSITIVE', intent: 'x'.repeat(300) }),
      ),
    ]);

    const result = await classifyReply('text', deps);

    expect(result.intent.length).toBeLessThanOrEqual(120);
  });
});
