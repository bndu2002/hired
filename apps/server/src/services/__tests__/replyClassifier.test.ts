/**
 * Reply classification recorder tests (Phase 6): event + cache writes,
 * the no-fallback-persistence rule, and the backfill pass.
 */

import { describe, expect, it } from 'vitest';
import type { EventRow } from '@hired/types';
import type { Contact } from '../../db/repositories/contact.repo.js';
import {
  backfillUnclassified,
  classifyAndRecord,
  type ClassifierDeps,
} from '../replyClassifier.js';
import { FALLBACK_CLASSIFICATION } from '../gemini.js';

// ─── fixture ────────────────────────────────────────────────────────────────

function contact(id: number): Contact {
  return {
    id,
    runId: 1,
    name: `Person ${id}`,
    title: null,
    tenureHint: null,
    email: null,
    emailVerified: false,
    emailFoundVia: null,
    emailVerifiedVia: null,
    linkedinUrl: null,
    gmailStatus: 'PENDING',
    linkedinStatus: 'REPLIED',
    gmailThreadId: null,
    linkedinThreadId: null,
    linkedinDmDraft: null,
    discoveredVia: null,
    createdAt: new Date().toISOString(),
  };
}

let eventId = 0;
function replyEvent(contactId: number, snippet: string): EventRow {
  eventId += 1;
  return {
    id: eventId,
    contactId,
    eventType: 'reply_received',
    payload: { channel: 'linkedin', snippet },
    createdAt: new Date().toISOString(),
  };
}

function makeFixture(options?: {
  classifyResult?: typeof FALLBACK_CLASSIFICATION;
  unclassified?: Contact[];
  replyEvents?: EventRow[];
}) {
  const appended: Array<{ contactId: number; type: string; payload: unknown }> = [];
  const cacheWrites: Array<{ contactId: number; sentiment: string; intent: string }> = [];
  const classifiedTexts: string[] = [];

  const deps: Partial<ClassifierDeps> = {
    classify: async (text) => {
      classifiedTexts.push(text);
      return (
        options?.classifyResult ?? {
          sentiment: 'POSITIVE' as const,
          intent: 'Agreed to refer',
          fallback: false,
        }
      );
    },
    appendEvent: (async (contactId: number, event: { type: string; payload: unknown }) => {
      appended.push({ contactId, type: event.type, payload: event.payload });
      return {} as never;
    }) as ClassifierDeps['appendEvent'],
    updateClassification: async (contactId, sentiment, intent) => {
      cacheWrites.push({ contactId, sentiment, intent });
    },
    listRepliedUnclassified: async () => options?.unclassified ?? [],
    listEventsByContactsAndTypes: async () => options?.replyEvents ?? [],
  };

  return { deps, appended, cacheWrites, classifiedTexts };
}

// ─── classifyAndRecord ──────────────────────────────────────────────────────

describe('classifyAndRecord', () => {
  it('writes the reply_classified event AND the cache columns', async () => {
    const f = makeFixture();

    const outcome = await classifyAndRecord(7, 'Sure, happy to refer!', f.deps);

    expect(outcome).toBe('classified');
    expect(f.appended).toEqual([
      {
        contactId: 7,
        type: 'reply_classified',
        payload: { sentiment: 'POSITIVE', intent: 'Agreed to refer' },
      },
    ]);
    expect(f.cacheWrites).toEqual([
      { contactId: 7, sentiment: 'POSITIVE', intent: 'Agreed to refer' },
    ]);
  });

  it('NEVER persists the Gemini-outage fallback — contact stays unclassified', async () => {
    const f = makeFixture({ classifyResult: FALLBACK_CLASSIFICATION });

    const outcome = await classifyAndRecord(7, 'some reply', f.deps);

    expect(outcome).toBe('skipped_fallback');
    expect(f.appended).toHaveLength(0);
    expect(f.cacheWrites).toHaveLength(0);
  });

  it('empty text → skipped without calling Gemini', async () => {
    const f = makeFixture();

    expect(await classifyAndRecord(7, '  ', f.deps)).toBe('skipped_empty');
    expect(f.classifiedTexts).toHaveLength(0);
  });
});

// ─── backfill ────────────────────────────────────────────────────────────────

describe('backfillUnclassified', () => {
  it('classifies replied contacts from their LATEST stored snippet', async () => {
    const f = makeFixture({
      unclassified: [contact(1)],
      replyEvents: [
        replyEvent(1, 'older snippet'),
        replyEvent(1, 'Sure, I will refer you!'),
      ],
    });

    const n = await backfillUnclassified(f.deps);

    expect(n).toBe(1);
    expect(f.classifiedTexts).toEqual(['Sure, I will refer you!']);
    expect(f.cacheWrites[0]?.contactId).toBe(1);
  });

  it('contacts whose reply events have no snippet are skipped quietly', async () => {
    const f = makeFixture({
      unclassified: [contact(1)],
      replyEvents: [replyEvent(1, '')],
    });

    expect(await backfillUnclassified(f.deps)).toBe(0);
    expect(f.classifiedTexts).toHaveLength(0);
  });

  it('empty backlog → zero work', async () => {
    const f = makeFixture({ unclassified: [] });
    expect(await backfillUnclassified(f.deps)).toBe(0);
  });

  it('batch cap keeps a big backlog from hogging a cycle', async () => {
    const many = Array.from({ length: 12 }, (_, i) => contact(i + 1));
    const f = makeFixture({
      unclassified: many,
      replyEvents: many.map((c) => replyEvent(c.id, `reply ${c.id}`)),
    });

    const n = await backfillUnclassified(f.deps);

    expect(n).toBe(5); // BACKFILL_BATCH
  });
});
