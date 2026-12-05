/**
 * Business-day math for the follow-up cadence (D11, tasks.md § 8.7).
 *
 * "3 business days" (Vandana's confirmed cadence, Dec 2026) means weekends
 * don't count: a DM sent Thursday comes due Tuesday. Pure, local-time, no
 * holiday calendar — LinkedIn outreach norms don't track Indian public
 * holidays closely enough to justify one in v1.
 */

const SATURDAY = 6;
const SUNDAY = 0;

function isWeekend(d: Date): boolean {
  const day = d.getDay();
  return day === SATURDAY || day === SUNDAY;
}

/**
 * The instant `n` business days after `start`: advance day by day,
 * counting only weekdays, preserving the time of day. n=0 returns a copy
 * of `start`.
 */
export function addBusinessDays(start: Date, n: number): Date {
  const result = new Date(start);
  let remaining = n;
  while (remaining > 0) {
    result.setDate(result.getDate() + 1);
    if (!isWeekend(result)) remaining -= 1;
  }
  return result;
}

/**
 * Is a follow-up due? True once `businessDays` business days have fully
 * elapsed since `lastSentAt`.
 */
export function isFollowupDue(
  lastSentAt: Date,
  businessDays: number,
  now: Date,
): boolean {
  return now.getTime() >= addBusinessDays(lastSentAt, businessDays).getTime();
}
