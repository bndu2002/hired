/**
 * Thread-watch policy (Dec 25 2026 — her locked rules).
 *
 * After a contact replies (REPLIED), the agent keeps re-reading the thread
 * ("watching") so later messages — theirs AND hers — stay visible in the
 * Responses tab and get classified. Lived gaps this closes: Sathya's thread
 * froze before her apology showed; Ganesh's "I'll update you after the
 * holidays" would have gone unseen.
 *
 * Auto rules, in order:
 *   - manual `thread_watch_set { via:'user' }` wins over everything, both
 *     directions (latest manual event decides);
 *   - a NEW inbound message after a negative classification re-arms the
 *     watch (`auto_reply_resume`, usually via the Gmail notification net);
 *   - marked_as_interview → stop (the goal is reached; it's her call now);
 *   - latest classification NEGATIVE → stop;
 *   - no inbound message for 14 days → stop (matches the expiry constant);
 *   - otherwise (positive or not-yet-classified, recent) → watch.
 */

/** Minimal event shape the reducer needs — EventRow and the activity
 *  service's event rows both satisfy it structurally. */
export interface WatchEvent {
  readonly eventType: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

/** Mirrors `linkedin.expire.reply_after_days` — a thread silent this long
 *  is closed business; the last nudge is hers to make manually. */
export const WATCH_INACTIVITY_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Event types the reducer needs — callers fetch exactly these. */
export const THREAD_WATCH_EVENT_TYPES = [
  'reply_received',
  'reply_classified',
  'marked_as_interview',
  'thread_watch_set',
] as const;

export interface ThreadWatchState {
  readonly watched: boolean;
  readonly mode: 'auto' | 'manual';
  /** Human-readable why — the Responses tab shows it next to the toggle. */
  readonly reason: string;
  /** Latest inbound message timestamp, when one exists. */
  readonly lastInboundAt: Date | null;
}

/** Reduce one REPLIED contact's (chronological) events to a watch state. */
export function computeWatchState(
  events: readonly WatchEvent[],
  now: Date,
): ThreadWatchState {
  let lastInboundAt: Date | null = null;
  let lastNegativeAt: Date | null = null;
  let lastClassification: 'POSITIVE' | 'NEGATIVE' | null = null;
  let interviewMarked = false;
  let manual: { on: boolean; at: Date } | null = null;

  for (const e of events) {
    switch (e.eventType) {
      case 'reply_received':
        lastInboundAt = new Date(e.createdAt);
        break;
      case 'reply_classified': {
        const sentiment = (e.payload as { sentiment?: string }).sentiment;
        if (sentiment === 'POSITIVE' || sentiment === 'NEGATIVE') {
          lastClassification = sentiment;
          if (sentiment === 'NEGATIVE') lastNegativeAt = new Date(e.createdAt);
        }
        break;
      }
      case 'marked_as_interview':
        interviewMarked = true;
        break;
      case 'thread_watch_set': {
        const p = e.payload as { on?: boolean; via?: string };
        if (typeof p.on === 'boolean' && p.via === 'user') {
          manual = { on: p.on, at: new Date(e.createdAt) };
        }
        break;
      }
      default:
        break;
    }
  }

  if (manual) {
    return {
      watched: manual.on,
      mode: 'manual',
      reason: manual.on ? 'switched on by you' : 'switched off by you',
      lastInboundAt,
    };
  }

  if (interviewMarked) {
    return {
      watched: false,
      mode: 'auto',
      reason: 'marked as interview',
      lastInboundAt,
    };
  }

  // A newer inbound than the last negative classification re-arms the
  // watch: they came back, so the old verdict no longer describes the
  // conversation.
  const negativeStands =
    lastClassification === 'NEGATIVE' &&
    (lastInboundAt === null ||
      (lastNegativeAt !== null && lastNegativeAt >= lastInboundAt));
  if (negativeStands) {
    return {
      watched: false,
      mode: 'auto',
      reason: 'reply classified negative',
      lastInboundAt,
    };
  }

  if (lastInboundAt === null) {
    return {
      watched: false,
      mode: 'auto',
      reason: 'no inbound message recorded',
      lastInboundAt,
    };
  }
  const silentMs = now.getTime() - lastInboundAt.getTime();
  if (silentMs > WATCH_INACTIVITY_DAYS * DAY_MS) {
    return {
      watched: false,
      mode: 'auto',
      reason: `no message for ${WATCH_INACTIVITY_DAYS}+ days`,
      lastInboundAt,
    };
  }

  return {
    watched: true,
    mode: 'auto',
    reason:
      lastClassification === 'POSITIVE'
        ? 'positive conversation in progress'
        : 'awaiting classification',
    lastInboundAt,
  };
}
