/** Business-day cadence math (tasks.md § 8.7). Dec 2026: Dec 3 = Thursday. */

import { describe, expect, it } from 'vitest';
import { addBusinessDays, isFollowupDue } from '../businessDays.js';

const THU = new Date(2026, 11, 3, 14, 30); // Thu Dec 3 2026, 14:30
const FRI = new Date(2026, 11, 4, 14, 30);

describe('addBusinessDays', () => {
  it('counts only weekdays: Thu + 3 → Tue', () => {
    const due = addBusinessDays(THU, 3);
    expect(due.getDate()).toBe(8); // Tue Dec 8
    expect(due.getDay()).toBe(2);
    expect(due.getHours()).toBe(14); // time of day preserved
  });

  it('Fri + 1 → Mon (weekend skipped)', () => {
    const due = addBusinessDays(FRI, 1);
    expect(due.getDate()).toBe(7); // Mon Dec 7
    expect(due.getDay()).toBe(1);
  });

  it('weekend start still lands on a weekday', () => {
    const sat = new Date(2026, 11, 5, 9, 0); // Sat Dec 5
    const due = addBusinessDays(sat, 1);
    expect(due.getDay()).toBe(1); // Mon Dec 7
  });

  it('n=0 returns the same instant without mutating the input', () => {
    const before = THU.getTime();
    expect(addBusinessDays(THU, 0).getTime()).toBe(before);
    expect(THU.getTime()).toBe(before);
  });
});

describe('isFollowupDue', () => {
  it('not due one minute before the cadence elapses', () => {
    const justBefore = new Date(2026, 11, 8, 14, 29); // Tue Dec 8, 14:29
    expect(isFollowupDue(THU, 3, justBefore)).toBe(false);
  });

  it('due exactly at the cadence instant and after', () => {
    const atDue = new Date(2026, 11, 8, 14, 30);
    const after = new Date(2026, 11, 9, 9, 0);
    expect(isFollowupDue(THU, 3, atDue)).toBe(true);
    expect(isFollowupDue(THU, 3, after)).toBe(true);
  });
});
