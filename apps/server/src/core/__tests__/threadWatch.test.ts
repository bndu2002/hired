/**
 * Thread-watch policy tests (Dec 25 2026 — her locked rules): auto-stop on
 * negative / interview / 14-day silence, auto-resume on a newer inbound,
 * manual override beating everything in both directions.
 */

import { describe, expect, it } from 'vitest';
import {
  computeWatchState,
  WATCH_INACTIVITY_DAYS,
  type WatchEvent,
} from '../threadWatch.js';

const NOW = new Date('2026-12-25T12:00:00.000Z');

function ev(
  eventType: string,
  payload: Record<string, unknown>,
  createdAt: string,
): WatchEvent {
  return { eventType, payload, createdAt };
}

const RECENT_REPLY = ev(
  'reply_received',
  { channel: 'linkedin', snippet: 'will update you after the holidays' },
  '2026-12-24T15:35:00.000Z',
);

describe('computeWatchState', () => {
  it('recent positive reply → watching (the Ganesh case)', () => {
    const s = computeWatchState(
      [
        RECENT_REPLY,
        ev('reply_classified', { sentiment: 'POSITIVE', intent: 'x' }, '2026-12-24T15:36:00.000Z'),
      ],
      NOW,
    );
    expect(s.watched).toBe(true);
    expect(s.mode).toBe('auto');
  });

  it('recent unclassified reply → watching (classification pending)', () => {
    expect(computeWatchState([RECENT_REPLY], NOW).watched).toBe(true);
  });

  it('negative classification → not watching', () => {
    const s = computeWatchState(
      [
        RECENT_REPLY,
        ev('reply_classified', { sentiment: 'NEGATIVE', intent: 'wrong company' }, '2026-12-24T15:36:00.000Z'),
      ],
      NOW,
    );
    expect(s.watched).toBe(false);
    expect(s.reason).toContain('negative');
  });

  it('a NEWER inbound after the negative re-arms the watch (they came back)', () => {
    const s = computeWatchState(
      [
        ev('reply_received', { snippet: 'not interested' }, '2026-12-10T10:00:00.000Z'),
        ev('reply_classified', { sentiment: 'NEGATIVE', intent: 'declined' }, '2026-12-10T10:01:00.000Z'),
        ev('reply_received', { snippet: 'actually, are you still looking?' }, '2026-12-24T10:00:00.000Z'),
      ],
      NOW,
    );
    expect(s.watched).toBe(true);
  });

  it('marked as interview → not watching (goal reached)', () => {
    const s = computeWatchState(
      [RECENT_REPLY, ev('marked_as_interview', {}, '2026-12-24T16:00:00.000Z')],
      NOW,
    );
    expect(s.watched).toBe(false);
    expect(s.reason).toContain('interview');
  });

  it(`silence past ${WATCH_INACTIVITY_DAYS} days → not watching`, () => {
    const s = computeWatchState(
      [ev('reply_received', { snippet: 'thanks!' }, '2026-12-01T10:00:00.000Z')],
      NOW,
    );
    expect(s.watched).toBe(false);
    expect(s.reason).toContain('days');
  });

  it('manual OFF beats a healthy positive thread', () => {
    const s = computeWatchState(
      [
        RECENT_REPLY,
        ev('thread_watch_set', { on: false, via: 'user' }, '2026-12-24T16:00:00.000Z'),
      ],
      NOW,
    );
    expect(s).toMatchObject({ watched: false, mode: 'manual' });
  });

  it('manual ON beats a negative classification', () => {
    const s = computeWatchState(
      [
        RECENT_REPLY,
        ev('reply_classified', { sentiment: 'NEGATIVE', intent: 'x' }, '2026-12-24T15:36:00.000Z'),
        ev('thread_watch_set', { on: true, via: 'user' }, '2026-12-24T16:00:00.000Z'),
      ],
      NOW,
    );
    expect(s).toMatchObject({ watched: true, mode: 'manual' });
  });

  it('no inbound at all → not watching', () => {
    expect(computeWatchState([], NOW).watched).toBe(false);
  });
});
