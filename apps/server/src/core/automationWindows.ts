/**
 * Pure time math for the D11 automation scheduler (tasks.md § 8.3).
 *
 * The send window keeps automated LinkedIn traffic inside human hours
 * (design.md § D11). All functions are pure — the scheduler injects `Date`s
 * and randomness so everything here is trivially unit-testable.
 *
 * Times are LOCAL time on purpose: the window describes when Vandana is
 * plausibly at a computer, and both she and this server live in the same
 * timezone (IST). No TZ gymnastics in v1.
 */

export interface SendWindow {
  /** Minutes since local midnight, inclusive start. */
  readonly startMinute: number;
  /** Minutes since local midnight, exclusive end. */
  readonly endMinute: number;
}

const WINDOW_RE = /^([01]?\d|2[0-3]):([0-5]\d)-([01]?\d|2[0-3]):([0-5]\d)$/;

/**
 * Parse a `HH:MM-HH:MM` window string (e.g. `09:30-19:30`). Returns null on
 * malformed input — the scheduler falls back to its default window and logs,
 * rather than halting automation over a typo in settings.
 *
 * `start === end` means "always open" (a deliberate 24/7 escape hatch).
 * `start > end` is an overnight window wrapping midnight (e.g. `20:00-02:00`).
 */
export function parseSendWindow(value: string): SendWindow | null {
  const m = WINDOW_RE.exec(value.trim());
  if (!m) return null;
  const [, sh, sm, eh, em] = m;
  if (sh === undefined || sm === undefined || eh === undefined || em === undefined) {
    return null;
  }
  return {
    startMinute: Number(sh) * 60 + Number(sm),
    endMinute: Number(eh) * 60 + Number(em),
  };
}

/** Minutes since local midnight for a Date. */
function minuteOfDay(date: Date): number {
  return date.getHours() * 60 + date.getMinutes();
}

/** Whether `date` falls inside the window (local time). */
export function isWithinWindow(date: Date, window: SendWindow): boolean {
  const t = minuteOfDay(date);
  if (window.startMinute === window.endMinute) return true; // 24/7
  if (window.startMinute < window.endMinute) {
    return t >= window.startMinute && t < window.endMinute;
  }
  // Overnight wrap: open from start→midnight and midnight→end.
  return t >= window.startMinute || t < window.endMinute;
}

/**
 * Milliseconds from `date` until the window next opens. Zero when already
 * inside. Second/millisecond components are conservatively ignored (we wait
 * to the top of the minute).
 */
export function msUntilWindowOpens(date: Date, window: SendWindow): number {
  if (isWithinWindow(date, window)) return 0;
  const t = minuteOfDay(date);
  const minutesUntil =
    t < window.startMinute
      ? window.startMinute - t
      : 24 * 60 - t + window.startMinute;
  return minutesUntil * 60_000;
}

/** Local-midnight start of the day containing `date`. */
export function startOfLocalDay(date: Date): Date {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

/**
 * Local-midnight Monday of the ISO week containing `date`. Used for the
 * weekly connect cap (LinkedIn's own invite limits are weekly-ish).
 */
export function startOfLocalWeekMonday(date: Date): Date {
  const d = startOfLocalDay(date);
  const day = d.getDay(); // 0 = Sunday
  const daysSinceMonday = (day + 6) % 7;
  d.setDate(d.getDate() - daysSinceMonday);
  return d;
}

/**
 * Pick a jittered delay in [minMs, maxMs] from a [0,1) random sample.
 * The scheduler passes `Math.random` in prod and a fixed value in tests.
 */
export function pickJitterMs(
  random: number,
  minMs: number,
  maxMs: number,
): number {
  return Math.floor(minMs + random * (maxMs - minMs));
}
