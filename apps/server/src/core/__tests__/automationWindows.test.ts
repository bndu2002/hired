/** Unit tests for the pure send-window math (tasks.md § 8.3). */

import { describe, expect, it } from 'vitest';
import {
  isWithinWindow,
  msUntilWindowOpens,
  parseSendWindow,
  pickJitterMs,
  startOfLocalDay,
  startOfLocalWeekMonday,
} from '../automationWindows.js';

/** Local date helper: 2026-12-02 was a Wednesday. */
function at(hours: number, minutes: number): Date {
  return new Date(2026, 11, 2, hours, minutes, 0, 0);
}

describe('parseSendWindow', () => {
  it('parses HH:MM-HH:MM', () => {
    expect(parseSendWindow('09:30-19:30')).toEqual({
      startMinute: 9 * 60 + 30,
      endMinute: 19 * 60 + 30,
    });
  });

  it('accepts single-digit hours and surrounding whitespace', () => {
    expect(parseSendWindow(' 9:05-23:59 ')).toEqual({
      startMinute: 9 * 60 + 5,
      endMinute: 23 * 60 + 59,
    });
  });

  it.each(['', '9-17', '09:30', '25:00-26:00', '09:60-10:00', 'banana'])(
    'returns null on malformed input %j',
    (raw) => {
      expect(parseSendWindow(raw)).toBeNull();
    },
  );
});

describe('isWithinWindow', () => {
  const window = parseSendWindow('09:30-19:30');
  if (!window) throw new Error('fixture window failed to parse');

  it('is true inside the window', () => {
    expect(isWithinWindow(at(9, 30), window)).toBe(true);
    expect(isWithinWindow(at(12, 0), window)).toBe(true);
    expect(isWithinWindow(at(19, 29), window)).toBe(true);
  });

  it('is false outside (end is exclusive, start inclusive)', () => {
    expect(isWithinWindow(at(9, 29), window)).toBe(false);
    expect(isWithinWindow(at(19, 30), window)).toBe(false);
    expect(isWithinWindow(at(2, 0), window)).toBe(false);
  });

  it('handles overnight wrap windows', () => {
    const night = parseSendWindow('20:00-02:00');
    if (!night) throw new Error('fixture window failed to parse');

    expect(isWithinWindow(at(21, 0), night)).toBe(true);
    expect(isWithinWindow(at(1, 59), night)).toBe(true);
    expect(isWithinWindow(at(2, 0), night)).toBe(false);
    expect(isWithinWindow(at(12, 0), night)).toBe(false);
  });

  it('treats start === end as always open (24/7 escape hatch)', () => {
    const always = parseSendWindow('00:00-00:00');
    if (!always) throw new Error('fixture window failed to parse');

    expect(isWithinWindow(at(3, 33), always)).toBe(true);
  });
});

describe('msUntilWindowOpens', () => {
  const window = parseSendWindow('09:30-19:30');
  if (!window) throw new Error('fixture window failed to parse');

  it('is zero inside the window', () => {
    expect(msUntilWindowOpens(at(10, 0), window)).toBe(0);
  });

  it('counts forward to today‑s opening when before it', () => {
    expect(msUntilWindowOpens(at(8, 30), window)).toBe(60 * 60_000);
  });

  it('wraps to tomorrow when after close', () => {
    // 21:00 → 09:30 next day = 12.5 hours
    expect(msUntilWindowOpens(at(21, 0), window)).toBe(12.5 * 60 * 60_000);
  });
});

describe('day/week starts', () => {
  it('startOfLocalDay zeroes the time', () => {
    const d = startOfLocalDay(at(15, 42));

    expect(d.getHours()).toBe(0);
    expect(d.getMinutes()).toBe(0);
    expect(d.getDate()).toBe(2);
  });

  it('startOfLocalWeekMonday finds the preceding Monday', () => {
    const monday = startOfLocalWeekMonday(at(15, 42)); // Wed Dec 2 2026

    expect(monday.getDay()).toBe(1);
    expect(monday.getDate()).toBe(30); // Mon Nov 30 2026
    expect(monday.getHours()).toBe(0);
  });

  it('a Monday maps to itself; a Sunday maps back six days', () => {
    const mon = new Date(2026, 10, 30, 13, 0); // Mon Nov 30
    const sun = new Date(2026, 11, 6, 13, 0); // Sun Dec 6

    expect(startOfLocalWeekMonday(mon).getDate()).toBe(30);
    expect(startOfLocalWeekMonday(sun).getDate()).toBe(30);
  });
});

describe('pickJitterMs', () => {
  it('spans [min, max) across the random range', () => {
    expect(pickJitterMs(0, 180_000, 720_000)).toBe(180_000);
    expect(pickJitterMs(0.5, 180_000, 720_000)).toBe(450_000);
    expect(pickJitterMs(0.999999, 180_000, 720_000)).toBeLessThan(720_000);
  });
});
