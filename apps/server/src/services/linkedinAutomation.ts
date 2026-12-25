/**
 * LinkedIn automation scheduler — the D11 guardrails core (tasks.md § 8.3).
 *
 * A single-flight loop that executes at most one LinkedIn action at a time,
 * with every guardrail enforced HERE, server-side, regardless of what the UI
 * shows:
 *
 *   1. Kill switch   — `linkedin.automation_enabled` is read before every
 *                      action; flipping it off stops the loop mid-queue.
 *   2. Send window   — actions only fire inside the configured local-time
 *                      window (default 09:30–19:30).
 *   3. Caps          — daily (and weekly, for connects) ceilings counted
 *                      from the append-only events table (via=linkedin_mcp),
 *                      so a process restart can't reset the meter.
 *   4. Jitter        — 3–12 min randomized gap after every executed action.
 *   5. Circuit breaker — `checkpoint` or `outcome_unknown` outcomes pause
 *                      ALL automation (enabled=false + paused_reason) until
 *                      the user resumes from the dashboard.
 *
 * The scheduler does NOT know how to perform actions. Action providers
 * (connects § 8.4, DMs § 8.6, follow-ups § 8.7) register themselves; each
 * provider hands back the next due action with an `execute()` that does the
 * MCP call AND writes its own events. Priority order: connect → dm →
 * followup (same order they age in the pipeline).
 */

import {
  isWithinWindow,
  msUntilWindowOpens,
  parseSendWindow,
  pickJitterMs,
  startOfLocalDay,
  startOfLocalWeekMonday,
  type SendWindow,
} from '../core/automationWindows.js';
import { makeEvent } from '../core/events.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import * as settingRepo from '../db/repositories/setting.repo.js';
import { logger } from '../logger.js';
import { SETTING_KEYS } from './settingsSeeder.js';
import {
  classifyToolError,
  LinkedInMcpUnavailableError,
  type ClassifiedOutcome,
} from './linkedinMcp.js';

// ─── action provider contract (implemented in §§ 8.4 / 8.6 / 8.7) ──────────

export type AutomationActionKind = 'connect' | 'dm' | 'followup';

export interface AutomationAction {
  readonly kind: AutomationActionKind;
  readonly contactId: number;
  /**
   * Perform the action: call the MCP server, write the resulting events
   * (with `via: 'linkedin_mcp'`), update status caches. Returns the
   * classified outcome; throws only on unexpected transport failures.
   */
  execute(): Promise<ClassifiedOutcome>;
}

export interface ActionProvider {
  readonly kind: AutomationActionKind;
  /** The next due action of this kind, or null when nothing is waiting. */
  nextDue(): Promise<AutomationAction | null>;
}

// ─── tunables ────────────────────────────────────────────────────────────────

const DEFAULT_SEND_WINDOW = '09:30-19:30';
const JITTER_MIN_MS = 3 * 60_000;
const JITTER_MAX_MS = 12 * 60_000;
const DELAY_DISABLED_MS = 30_000;
const DELAY_IDLE_MS = 60_000;
const DELAY_MCP_UNAVAILABLE_MS = 60_000;
const DELAY_OUTSIDE_WINDOW_MAX_MS = 15 * 60_000;

const DEFAULT_CAPS = {
  connectsPerDay: 12,
  connectsPerWeek: 40,
  dmsPerDay: 10,
  followupsPerDay: 10,
} as const;

// ─── injectable dependencies (narrow, for tests) ────────────────────────────

export interface SchedulerDeps {
  readonly getSetting: (key: string) => Promise<string | null>;
  readonly setSetting: (key: string, value: string) => Promise<void>;
  readonly countAutomatedSince: (
    eventTypes: readonly string[],
    since: Date,
  ) => Promise<number>;
  readonly now?: () => Date;
  readonly random?: () => number;
}

function defaultDeps(): SchedulerDeps {
  return {
    getSetting: async (key) => (await settingRepo.get(key))?.value ?? null,
    setSetting: async (key, value) => {
      await settingRepo.set(key, value);
    },
    countAutomatedSince: eventRepo.countAutomatedSince,
  };
}

// ─── tick result (what runOnce decided and why) ─────────────────────────────

export type TickResult =
  | { readonly kind: 'disabled'; readonly nextDelayMs: number }
  | { readonly kind: 'outside_window'; readonly nextDelayMs: number }
  | { readonly kind: 'idle'; readonly nextDelayMs: number }
  | { readonly kind: 'mcp_unavailable'; readonly nextDelayMs: number }
  | {
      readonly kind: 'executed';
      readonly action: AutomationActionKind;
      readonly contactId: number;
      readonly outcome: ClassifiedOutcome;
      readonly nextDelayMs: number;
    }
  | {
      readonly kind: 'breaker_tripped';
      readonly reason: string;
      readonly nextDelayMs: number;
    };

export interface CapUsage {
  readonly usedToday: number;
  readonly dayLimit: number;
  readonly usedThisWeek?: number;
  readonly weekLimit?: number;
}

export interface AutomationStatus {
  readonly enabled: boolean;
  readonly pausedReason: string | null;
  readonly sendWindow: string;
  readonly withinWindow: boolean;
  readonly running: boolean;
  /**
   * Consecutive ticks that tried to act and failed (retriable outcomes or
   * MCP unavailable). Dec 17 incident: zombie MCP processes made every
   * action fail 'retriable' for three days while the banner showed green —
   * the dashboard surfaces a warning once this streak passes a threshold.
   * Resets on any successful action (or breaker trip, which is loud).
   */
  readonly failureStreak: number;
  /** The last failure's reason while a streak is active; null otherwise. */
  readonly lastFailureReason: string | null;
  /** Consecutive skipped_permanent outcomes — the silent-queue-drain
   *  signal (Dec 2026 LinkedIn redesign incidents). */
  readonly skipStreak: number;
  readonly lastSkipReason: string | null;
  /** ISO time of the last scheduler tick; null since process start. The
   *  UI shows an offline banner when this goes stale (laptop sleep). */
  readonly lastTickAt: string | null;
  readonly caps: {
    readonly connects: CapUsage;
    readonly dms: CapUsage;
    readonly followups: CapUsage;
  };
}

// ─── the scheduler ───────────────────────────────────────────────────────────

export class LinkedInAutomationScheduler {
  private readonly providers: ActionProvider[] = [];
  private readonly deps: SchedulerDeps;
  private readonly now: () => Date;
  private readonly random: () => number;
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private ticking = false;
  private failureStreak = 0;
  private lastFailureReason: string | null = null;
  /** Consecutive skipped_permanent action outcomes. Skips are "successful"
   *  ticks, so the failure streak never sees them — but 4 profiles skipped
   *  in a row was exactly how the Dec 2026 LinkedIn-redesign incidents
   *  drained the queue silently. Surfaced as its own banner. */
  private skipStreak = 0;
  private lastSkipReason: string | null = null;
  /** When the scheduler last ran a tick — the UI's "agent is alive" signal
   *  (laptop sleep froze everything for 17h on Dec 18 with a green UI). */
  private lastTickAt: Date | null = null;

  constructor(deps?: Partial<SchedulerDeps>) {
    this.deps = { ...defaultDeps(), ...deps };
    this.now = this.deps.now ?? (() => new Date());
    this.random = this.deps.random ?? Math.random;
  }

  /**
   * Register an action provider. Call order defines priority — index.ts
   * registers connect, then dm, then followup.
   */
  registerProvider(provider: ActionProvider): void {
    this.providers.push(provider);
  }

  // ── settings readers ──

  private async isEnabled(): Promise<boolean> {
    const v = await this.deps.getSetting(SETTING_KEYS.linkedinAutomationEnabled);
    return v === 'true';
  }

  private async sendWindowSetting(): Promise<string> {
    return (
      (await this.deps.getSetting(SETTING_KEYS.linkedinSendWindow)) ??
      DEFAULT_SEND_WINDOW
    );
  }

  private async resolveWindow(): Promise<SendWindow> {
    const raw = await this.sendWindowSetting();
    const parsed = parseSendWindow(raw);
    if (parsed) return parsed;
    logger.warn(
      { raw },
      'linkedin automation: malformed send window setting; using default',
    );
    const fallback = parseSendWindow(DEFAULT_SEND_WINDOW);
    if (!fallback) throw new Error('default send window failed to parse'); // unreachable
    return fallback;
  }

  private async capNumber(key: string, fallback: number): Promise<number> {
    const raw = await this.deps.getSetting(key);
    const n = raw === null ? NaN : Number.parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  }

  // ── cap accounting (from the append-only event log) ──

  private async capUsageFor(kind: AutomationActionKind): Promise<CapUsage> {
    const nowDate = this.now();
    const dayStart = startOfLocalDay(nowDate);
    switch (kind) {
      case 'connect': {
        const [dayLimit, weekLimit, usedToday, usedThisWeek] = await Promise.all([
          this.capNumber(
            SETTING_KEYS.linkedinCapsConnectsPerDay,
            DEFAULT_CAPS.connectsPerDay,
          ),
          this.capNumber(
            SETTING_KEYS.linkedinCapsConnectsPerWeek,
            DEFAULT_CAPS.connectsPerWeek,
          ),
          this.deps.countAutomatedSince(['linkedin_connect_sent'], dayStart),
          this.deps.countAutomatedSince(
            ['linkedin_connect_sent'],
            startOfLocalWeekMonday(nowDate),
          ),
        ]);
        return { usedToday, dayLimit, usedThisWeek, weekLimit };
      }
      case 'dm': {
        const [dayLimit, usedToday] = await Promise.all([
          this.capNumber(SETTING_KEYS.linkedinCapsDmsPerDay, DEFAULT_CAPS.dmsPerDay),
          this.deps.countAutomatedSince(['linkedin_dm_sent'], dayStart),
        ]);
        return { usedToday, dayLimit };
      }
      case 'followup': {
        const [dayLimit, usedToday] = await Promise.all([
          this.capNumber(
            SETTING_KEYS.linkedinCapsFollowupsPerDay,
            DEFAULT_CAPS.followupsPerDay,
          ),
          // Contextual nudges (Dec 25 2026) share this cap: one daily
          // budget for every "bump a silent thread" message.
          this.deps.countAutomatedSince(['followup_sent', 'nudge_sent'], dayStart),
        ]);
        return { usedToday, dayLimit };
      }
    }
  }

  private capReached(usage: CapUsage): boolean {
    if (usage.usedToday >= usage.dayLimit) return true;
    if (
      usage.weekLimit !== undefined &&
      usage.usedThisWeek !== undefined &&
      usage.usedThisWeek >= usage.weekLimit
    ) {
      return true;
    }
    return false;
  }

  /** Count a failed action attempt toward the visible streak. */
  /** Persist a failed attempt on the contact's event log so the queue UI
   *  can show "stuck" with the reason instead of looking merely slow.
   *  Best-effort: a logging failure must never fail the tick. */
  private async appendFailureEvent(
    contactId: number,
    kind: AutomationActionKind,
    outcome: ClassifiedOutcome,
  ): Promise<void> {
    try {
      await eventRepo.append(
        contactId,
        makeEvent('linkedin_action_failed', {
          kind,
          reason: outcome.reason,
          outcome:
            outcome.outcome === 'retriable' ? 'retriable' : 'breaker_tripped',
        }),
      );
    } catch (err) {
      logger.warn(
        { err, contactId },
        'linkedin automation: could not persist linkedin_action_failed event',
      );
    }
  }

  private recordFailure(reason: string): void {
    this.failureStreak += 1;
    this.lastFailureReason = reason;
    if (this.failureStreak === 3 || this.failureStreak % 10 === 0) {
      logger.error(
        { failureStreak: this.failureStreak, reason },
        'linkedin automation: repeated action failures — check the MCP server/browser',
      );
    }
  }

  // ── circuit breaker ──

  /**
   * Pause ALL automation. Writes the kill switch + reason; the dashboard
   * surfaces the reason and offers Resume (D11).
   */
  async tripBreaker(reason: string): Promise<void> {
    await this.deps.setSetting(SETTING_KEYS.linkedinAutomationEnabled, 'false');
    await this.deps.setSetting(
      SETTING_KEYS.linkedinAutomationPausedReason,
      reason,
    );
    logger.error({ reason }, 'linkedin automation: circuit breaker tripped');
  }

  /** User-initiated pause (dashboard button). Same mechanism, calmer log. */
  async pause(reason: string): Promise<void> {
    await this.deps.setSetting(SETTING_KEYS.linkedinAutomationEnabled, 'false');
    await this.deps.setSetting(
      SETTING_KEYS.linkedinAutomationPausedReason,
      reason,
    );
    logger.info({ reason }, 'linkedin automation: paused by user');
  }

  /** Re-enable automation and clear the paused reason. */
  async resume(): Promise<void> {
    await this.deps.setSetting(SETTING_KEYS.linkedinAutomationEnabled, 'true');
    await this.deps.setSetting(SETTING_KEYS.linkedinAutomationPausedReason, '');
    logger.info('linkedin automation: resumed');
  }

  // ── status (for the dashboard) ──

  async getStatus(): Promise<AutomationStatus> {
    const [enabled, pausedReasonRaw, windowRaw, connects, dms, followups] =
      await Promise.all([
        this.isEnabled(),
        this.deps.getSetting(SETTING_KEYS.linkedinAutomationPausedReason),
        this.sendWindowSetting(),
        this.capUsageFor('connect'),
        this.capUsageFor('dm'),
        this.capUsageFor('followup'),
      ]);
    const window = parseSendWindow(windowRaw) ?? parseSendWindow(DEFAULT_SEND_WINDOW);
    return {
      enabled,
      pausedReason: pausedReasonRaw === '' ? null : pausedReasonRaw,
      sendWindow: windowRaw,
      withinWindow: window ? isWithinWindow(this.now(), window) : true,
      running: !this.stopped,
      failureStreak: this.failureStreak,
      lastFailureReason: this.failureStreak > 0 ? this.lastFailureReason : null,
      skipStreak: this.skipStreak,
      lastSkipReason: this.skipStreak > 0 ? this.lastSkipReason : null,
      lastTickAt: this.lastTickAt ? this.lastTickAt.toISOString() : null,
      caps: { connects, dms, followups },
    };
  }

  // ── the tick ──

  /**
   * Single-flight wrapper around `runOnce()`: returns null when a tick is
   * already executing. The timer loop AND any manual trigger (the § 8.9
   * dev endpoint) must come through here — two concurrent ticks can each
   * select the same due action before the other's writes land, producing
   * duplicate events (observed live in the 8.9 drill: events 369/370).
   */
  async tryRunOnce(): Promise<TickResult | null> {
    if (this.ticking) return null;
    this.ticking = true;
    try {
      return await this.runOnce();
    } finally {
      this.ticking = false;
    }
  }

  /**
   * One scheduling decision: either execute exactly one due action or
   * explain why nothing ran. Returns the delay until the next tick.
   * Exposed for tests; production goes through `tryRunOnce()`.
   */
  async runOnce(): Promise<TickResult> {
    this.lastTickAt = this.now();
    if (!(await this.isEnabled())) {
      return { kind: 'disabled', nextDelayMs: DELAY_DISABLED_MS };
    }

    const window = await this.resolveWindow();
    const nowDate = this.now();
    if (!isWithinWindow(nowDate, window)) {
      const wait = Math.min(
        msUntilWindowOpens(nowDate, window),
        DELAY_OUTSIDE_WINDOW_MAX_MS,
      );
      return { kind: 'outside_window', nextDelayMs: Math.max(wait, 60_000) };
    }

    for (const provider of this.providers) {
      const usage = await this.capUsageFor(provider.kind);
      if (this.capReached(usage)) {
        logger.debug(
          { kind: provider.kind, usage },
          'linkedin automation: cap reached, skipping kind',
        );
        continue;
      }

      const action = await provider.nextDue();
      if (!action) continue;

      // Re-check the kill switch immediately before executing: the user may
      // have paused while we were querying (kill switch respected mid-queue).
      if (!(await this.isEnabled())) {
        return { kind: 'disabled', nextDelayMs: DELAY_DISABLED_MS };
      }

      let outcome: ClassifiedOutcome;
      try {
        outcome = await action.execute();
      } catch (err) {
        if (err instanceof LinkedInMcpUnavailableError) {
          this.recordFailure(err.message);
          return { kind: 'mcp_unavailable', nextDelayMs: DELAY_MCP_UNAVAILABLE_MS };
        }
        outcome = classifyToolError(err);
      }

      if (outcome.outcome === 'checkpoint' || outcome.outcome === 'outcome_unknown') {
        const reason = `${action.kind} for contact ${action.contactId}: [${outcome.outcome}] ${outcome.reason}`;
        await this.appendFailureEvent(action.contactId, action.kind, outcome);
        await this.tripBreaker(reason);
        return { kind: 'breaker_tripped', reason, nextDelayMs: DELAY_DISABLED_MS };
      }

      if (outcome.outcome === 'retriable') {
        this.recordFailure(outcome.reason);
        await this.appendFailureEvent(action.contactId, action.kind, outcome);
        logger.warn(
          {
            kind: action.kind,
            contactId: action.contactId,
            reason: outcome.reason,
            failureStreak: this.failureStreak,
          },
          'linkedin automation: action failed, will retry on a later tick',
        );
      } else {
        this.failureStreak = 0;
        this.lastFailureReason = null;
        if (outcome.outcome === 'skipped_permanent') {
          this.skipStreak += 1;
          this.lastSkipReason = outcome.reason;
          if (this.skipStreak >= 2) {
            logger.warn(
              { skipStreak: this.skipStreak, reason: outcome.reason },
              'linkedin automation: consecutive permanent skips — possible LinkedIn UI change',
            );
          }
        } else {
          this.skipStreak = 0;
          this.lastSkipReason = null;
        }
        logger.info(
          { kind: action.kind, contactId: action.contactId, outcome: outcome.outcome },
          'linkedin automation: action executed',
        );
      }

      // Jitter after EVERY attempt (success or retriable failure) — never
      // hammer LinkedIn in a tight loop (D11 pacing).
      return {
        kind: 'executed',
        action: action.kind,
        contactId: action.contactId,
        outcome,
        nextDelayMs: pickJitterMs(this.random(), JITTER_MIN_MS, JITTER_MAX_MS),
      };
    }

    return { kind: 'idle', nextDelayMs: DELAY_IDLE_MS };
  }

  // ── lifecycle ──

  /** Start the timer loop. Idempotent. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    logger.info('linkedin automation scheduler started');
    this.scheduleNext(1_000);
  }

  /** Stop the loop (server shutdown). In-flight tick finishes naturally. */
  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.tick();
    }, delayMs);
    // Don't hold the process open just for the scheduler.
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    let delay = DELAY_IDLE_MS;
    try {
      const result = await this.tryRunOnce();
      // null = a manual trigger's tick is mid-flight; fall through to the
      // finally block, which keeps the timer loop alive on the idle delay.
      if (result === null) return;
      delay = result.nextDelayMs;
      if (result.kind !== 'idle' && result.kind !== 'disabled') {
        logger.debug({ result: result.kind, nextDelayMs: delay }, 'automation tick');
      }
    } catch (err) {
      // A tick must never kill the loop; log and try again later.
      logger.error({ err }, 'linkedin automation: tick failed');
    } finally {
      this.scheduleNext(delay);
    }
  }
}

// ─── process-wide singleton ──────────────────────────────────────────────────

/**
 * The one scheduler instance. index.ts registers providers and starts it;
 * routes use it for status / pause / resume.
 */
export const automationScheduler = new LinkedInAutomationScheduler();
