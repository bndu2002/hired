/**
 * Reply classification recorder (Phase 6, spec § 4.5 + design.md § 12).
 *
 * Sits between the two reply detectors (the MCP poller and the Gmail
 * inbound poller) and Gemini:
 *
 *   classifyAndRecord(contactId, text)
 *     → Gemini `classifyReply` (3 retries, spec fallback — never throws)
 *     → `reply_classified { sentiment, intent }` event appended
 *     → contact's sentiment/intent_label cache columns updated
 *
 * Fallback classifications ({NEGATIVE, 'unclassified'}) are NOT persisted:
 * writing a made-up NEGATIVE would poison the Responses pills. The contact
 * keeps sentiment NULL (UI shows UNCLASSIFIED) and the backfill retries on
 * a later pass, when Gemini is presumably reachable again.
 *
 *   backfillUnclassified(limit)
 *     → classifies replied-but-unclassified contacts from their stored
 *       reply snippet. Catches replies recorded before this shipped and
 *       any inline call that died mid-flight.
 */

import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import { makeEvent } from '../core/events.js';
import { logger } from '../logger.js';
import { classifyReply, type ReplyClassification } from './gemini.js';

// ─── injectable deps ─────────────────────────────────────────────────────────

export interface ClassifierDeps {
  readonly classify: (text: string) => Promise<ReplyClassification>;
  readonly appendEvent: typeof eventRepo.append;
  readonly updateClassification: typeof contactRepo.updateClassification;
  readonly listRepliedUnclassified: typeof contactRepo.listRepliedUnclassified;
  readonly listEventsByContactsAndTypes: typeof eventRepo.listByContactsAndTypes;
}

function defaultDeps(): ClassifierDeps {
  return {
    classify: (text) => classifyReply(text),
    appendEvent: eventRepo.append,
    updateClassification: contactRepo.updateClassification,
    listRepliedUnclassified: contactRepo.listRepliedUnclassified,
    listEventsByContactsAndTypes: eventRepo.listByContactsAndTypes,
  };
}

// ─── record one ──────────────────────────────────────────────────────────────

export type ClassifyOutcome = 'classified' | 'skipped_fallback' | 'skipped_empty';

/**
 * Classify one reply text and persist event + cache. Never throws — a
 * classification failure must never break reply detection.
 */
export async function classifyAndRecord(
  contactId: number,
  replyText: string,
  overrides?: Partial<ClassifierDeps>,
): Promise<ClassifyOutcome> {
  const deps: ClassifierDeps = { ...defaultDeps(), ...overrides };
  if (!replyText.trim()) return 'skipped_empty';

  const result = await deps.classify(replyText);
  if (result.fallback) {
    logger.warn(
      { contactId },
      'reply classifier: Gemini unavailable — leaving contact unclassified for the backfill',
    );
    return 'skipped_fallback';
  }

  await deps.appendEvent(
    contactId,
    makeEvent('reply_classified', {
      sentiment: result.sentiment,
      intent: result.intent,
    }),
  );
  await deps.updateClassification(contactId, result.sentiment, result.intent);
  logger.info(
    { contactId, sentiment: result.sentiment, intent: result.intent },
    'reply classifier: reply classified',
  );
  return 'classified';
}

// ─── backfill ────────────────────────────────────────────────────────────────

/** Keep the backfill light — it shares a cycle with LinkedIn page reads. */
const BACKFILL_BATCH = 5;

/**
 * Classify replied-but-unclassified contacts from the latest stored reply
 * snippet. Returns how many got classified. Contacts whose stored snippet
 * is empty are skipped quietly (nothing to classify until a richer reply
 * event arrives).
 */
export async function backfillUnclassified(
  overrides?: Partial<ClassifierDeps>,
): Promise<number> {
  const deps: ClassifierDeps = { ...defaultDeps(), ...overrides };
  const contacts = (await deps.listRepliedUnclassified()).slice(0, BACKFILL_BATCH);
  if (contacts.length === 0) return 0;

  const events = await deps.listEventsByContactsAndTypes(
    contacts.map((c) => c.id),
    ['reply_received'],
  );
  const latestSnippet = new Map<number, string>();
  for (const e of events) {
    const snippet = (e.payload as { snippet?: string }).snippet;
    if (typeof snippet === 'string' && snippet.trim()) {
      latestSnippet.set(e.contactId, snippet); // chronological — last wins
    }
  }

  let classified = 0;
  for (const contact of contacts) {
    const snippet = latestSnippet.get(contact.id);
    if (!snippet) continue;
    const outcome = await classifyAndRecord(contact.id, snippet, overrides);
    if (outcome === 'classified') classified += 1;
  }
  return classified;
}
