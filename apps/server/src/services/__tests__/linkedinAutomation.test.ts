/**
 * Unit tests for the D11 automation scheduler (tasks.md § 8.3).
 *
 * Every dependency is injected — settings, cap counting, clock, randomness,
 * action providers — so these tests exercise the real guardrail logic with
 * zero I/O: caps block the Nth action, the window blocks outside hours, the
 * breaker trips and stays tripped, and the kill switch is respected
 * mid-queue.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SETTING_KEYS } from '../settingsSeeder.js';
import {
  LinkedInAutomationScheduler,
  type ActionProvider,
  type AutomationAction,
} from '../linkedinAutomation.js';
import { LinkedInMcpUnavailableError } from '../linkedinMcp.js';

// ─── fixture plumbing ────────────────────────────────────────────────────────

/** In-memory settings store seeded with automation ON inside the window. */
function makeStore(overrides: Record<string, string> = {}): Map<string, string> {
  return new Map<string, string>([
    [SETTING_KEYS.linkedinAutomationEnabled, 'true'],
    [SETTING_KEYS.linkedinAutomationPausedReason, ''],
    [SETTING_KEYS.linkedinSendWindow, '09:30-19:30'],
    [SETTING_KEYS.linkedinCapsConnectsPerDay, '2'],
    [SETTING_KEYS.linkedinCapsConnectsPerWeek, '5'],
    [SETTING_KEYS.linkedinCapsDmsPerDay, '2'],
    [SETTING_KEYS.linkedinCapsFollowupsPerDay, '2'],
    ...Object.entries(overrides),
  ]);
}

interface Harness {
  scheduler: LinkedInAutomationScheduler;
  store: Map<string, string>;
  counts: Record<string, number>;
}

function makeScheduler(options?: {
  settings?: Record<string, string>;
  counts?: Record<string, number>; // keyed by event type
  nowHour?: number;
}): Harness {
  const store = makeStore(options?.settings ?? {});
  const counts: Record<string, number> = options?.counts ?? {};
  const scheduler = new LinkedInAutomationScheduler({
    getSetting: async (key) => store.get(key) ?? null,
    setSetting: async (key, value) => {
      store.set(key, value);
    },
    countAutomatedSince: async (types) =>
      types.reduce((sum, t) => sum + (counts[t] ?? 0), 0),
    now: () => new Date(2026, 11, 2, options?.nowHour ?? 12, 0, 0, 0),
    random: () => 0, // deterministic jitter = minimum (3 min)
  });
  return { scheduler, store, counts };
}

function makeAction(
  kind: AutomationAction['kind'],
  execute: AutomationAction['execute'],
  contactId = 1,
): AutomationAction {
  return { kind, contactId, execute };
}

function providerOf(
  kind: ActionProvider['kind'],
  nextDue: ActionProvider['nextDue'],
): ActionProvider {
  return { kind, nextDue };
}

// ─── tests ───────────────────────────────────────────────────────────────────

describe('LinkedInAutomationScheduler.runOnce', () => {
  let executed: string[];

  beforeEach(() => {
    executed = [];
  });

  it('does nothing when the kill switch is off', async () => {
    const { scheduler } = makeScheduler({
      settings: { [SETTING_KEYS.linkedinAutomationEnabled]: 'false' },
    });
    scheduler.registerProvider(
      providerOf('connect', async () =>
        makeAction('connect', async () => {
          executed.push('connect');
          return { outcome: 'ok', reason: 'sent' };
        }),
      ),
    );

    const result = await scheduler.runOnce();

    expect(result.kind).toBe('disabled');
    expect(executed).toEqual([]);
  });

  it('blocks outside the send window and waits for it', async () => {
    const { scheduler } = makeScheduler({ nowHour: 6 }); // 06:00 < 09:30
    scheduler.registerProvider(
      providerOf('connect', async () =>
        makeAction('connect', async () => {
          executed.push('connect');
          return { outcome: 'ok', reason: 'sent' };
        }),
      ),
    );

    const result = await scheduler.runOnce();

    expect(result.kind).toBe('outside_window');
    expect(executed).toEqual([]);
  });

  it('executes the highest-priority due action and jitters after', async () => {
    const { scheduler } = makeScheduler();
    scheduler.registerProvider(
      providerOf('connect', async () =>
        makeAction('connect', async () => {
          executed.push('connect');
          return { outcome: 'ok', reason: 'sent' };
        }, 42),
      ),
    );
    scheduler.registerProvider(
      providerOf('dm', async () =>
        makeAction('dm', async () => {
          executed.push('dm');
          return { outcome: 'ok', reason: 'sent' };
        }),
      ),
    );

    const result = await scheduler.runOnce();

    expect(executed).toEqual(['connect']); // one action per tick, connect first
    expect(result).toMatchObject({
      kind: 'executed',
      action: 'connect',
      contactId: 42,
    });
    if (result.kind === 'executed') {
      expect(result.nextDelayMs).toBeGreaterThanOrEqual(3 * 60_000);
      expect(result.nextDelayMs).toBeLessThanOrEqual(12 * 60_000);
    }
  });

  it('skips a kind whose daily cap is reached and falls through to the next', async () => {
    const { scheduler } = makeScheduler({
      counts: { linkedin_connect_sent: 2 }, // daily cap is 2
    });
    scheduler.registerProvider(
      providerOf('connect', async () =>
        makeAction('connect', async () => {
          executed.push('connect');
          return { outcome: 'ok', reason: 'sent' };
        }),
      ),
    );
    scheduler.registerProvider(
      providerOf('dm', async () =>
        makeAction('dm', async () => {
          executed.push('dm');
          return { outcome: 'ok', reason: 'sent' };
        }),
      ),
    );

    const result = await scheduler.runOnce();

    expect(executed).toEqual(['dm']);
    expect(result).toMatchObject({ kind: 'executed', action: 'dm' });
  });

  it('enforces the WEEKLY connect cap independently of the daily one', async () => {
    const { scheduler } = makeScheduler({
      settings: { [SETTING_KEYS.linkedinCapsConnectsPerDay]: '100' },
      counts: { linkedin_connect_sent: 5 }, // weekly cap is 5
    });
    scheduler.registerProvider(
      providerOf('connect', async () =>
        makeAction('connect', async () => {
          executed.push('connect');
          return { outcome: 'ok', reason: 'sent' };
        }),
      ),
    );

    const result = await scheduler.runOnce();

    expect(executed).toEqual([]);
    expect(result.kind).toBe('idle');
  });

  it('trips the breaker on a checkpoint outcome and records the reason', async () => {
    const { scheduler, store } = makeScheduler();
    scheduler.registerProvider(
      providerOf('dm', async () =>
        makeAction('dm', async () => ({
          outcome: 'checkpoint',
          reason: 'CAPTCHA wall',
        }), 7),
      ),
    );

    const result = await scheduler.runOnce();

    expect(result.kind).toBe('breaker_tripped');
    expect(store.get(SETTING_KEYS.linkedinAutomationEnabled)).toBe('false');
    expect(store.get(SETTING_KEYS.linkedinAutomationPausedReason)).toMatch(
      /dm for contact 7.*CAPTCHA wall/,
    );
  });

  it('trips the breaker on outcome_unknown (never blind-retry, D11)', async () => {
    const { scheduler, store } = makeScheduler();
    scheduler.registerProvider(
      providerOf('connect', async () =>
        makeAction('connect', async () => ({
          outcome: 'outcome_unknown',
          reason: 'browser went away mid-call',
        })),
      ),
    );

    const result = await scheduler.runOnce();

    expect(result.kind).toBe('breaker_tripped');
    expect(store.get(SETTING_KEYS.linkedinAutomationEnabled)).toBe('false');
  });

  it('stays tripped: the next tick is disabled without a resume', async () => {
    const { scheduler } = makeScheduler();
    const execute = vi
      .fn()
      .mockResolvedValue({ outcome: 'checkpoint', reason: 'challenge' });
    scheduler.registerProvider(
      providerOf('connect', async () => makeAction('connect', execute)),
    );

    await scheduler.runOnce();
    const second = await scheduler.runOnce();

    expect(second.kind).toBe('disabled');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('resume() re-enables and clears the paused reason', async () => {
    const { scheduler, store } = makeScheduler();
    scheduler.registerProvider(
      providerOf('connect', async () =>
        makeAction('connect', async () => ({
          outcome: 'checkpoint',
          reason: 'challenge',
        })),
      ),
    );
    await scheduler.runOnce();

    await scheduler.resume();

    expect(store.get(SETTING_KEYS.linkedinAutomationEnabled)).toBe('true');
    const status = await scheduler.getStatus();
    expect(status.enabled).toBe(true);
    expect(status.pausedReason).toBeNull();
  });

  it('respects the kill switch flipped mid-queue (after nextDue, before execute)', async () => {
    const { scheduler, store } = makeScheduler();
    scheduler.registerProvider(
      providerOf('connect', async () => {
        // Simulate the user pausing from the dashboard while we were
        // selecting the next action.
        store.set(SETTING_KEYS.linkedinAutomationEnabled, 'false');
        return makeAction('connect', async () => {
          executed.push('connect');
          return { outcome: 'ok', reason: 'sent' };
        });
      }),
    );

    const result = await scheduler.runOnce();

    expect(result.kind).toBe('disabled');
    expect(executed).toEqual([]);
  });

  it('treats retriable failures as executed (jitter, no breaker)', async () => {
    const { scheduler, store } = makeScheduler();
    scheduler.registerProvider(
      providerOf('dm', async () =>
        makeAction('dm', async () => ({
          outcome: 'retriable',
          reason: 'composer occupied',
        })),
      ),
    );

    const result = await scheduler.runOnce();

    expect(result.kind).toBe('executed');
    expect(store.get(SETTING_KEYS.linkedinAutomationEnabled)).toBe('true');
  });

  it('backs off quietly when the MCP server is unavailable', async () => {
    const { scheduler, store } = makeScheduler();
    scheduler.registerProvider(
      providerOf('connect', async () =>
        makeAction('connect', async () => {
          throw new LinkedInMcpUnavailableError(Date.now() + 60_000);
        }),
      ),
    );

    const result = await scheduler.runOnce();

    expect(result.kind).toBe('mcp_unavailable');
    expect(store.get(SETTING_KEYS.linkedinAutomationEnabled)).toBe('true'); // no trip
  });

  it('classifies unexpected execute() throws — checkpoint text trips the breaker', async () => {
    const { scheduler, store } = makeScheduler();
    scheduler.registerProvider(
      providerOf('connect', async () =>
        makeAction('connect', async () => {
          throw new Error('LinkedIn security checkpoint reached');
        }),
      ),
    );

    const result = await scheduler.runOnce();

    expect(result.kind).toBe('breaker_tripped');
    expect(store.get(SETTING_KEYS.linkedinAutomationEnabled)).toBe('false');
  });

  it('falls back to the default window when the setting is malformed', async () => {
    const { scheduler } = makeScheduler({
      settings: { [SETTING_KEYS.linkedinSendWindow]: 'not-a-window' },
      nowHour: 12, // inside the 09:30-19:30 default
    });
    scheduler.registerProvider(
      providerOf('connect', async () =>
        makeAction('connect', async () => {
          executed.push('connect');
          return { outcome: 'ok', reason: 'sent' };
        }),
      ),
    );

    const result = await scheduler.runOnce();

    expect(result.kind).toBe('executed');
  });

  it('is idle when no provider has due work', async () => {
    const { scheduler } = makeScheduler();
    scheduler.registerProvider(providerOf('connect', async () => null));
    scheduler.registerProvider(providerOf('dm', async () => null));

    const result = await scheduler.runOnce();

    expect(result.kind).toBe('idle');
  });
});

describe('LinkedInAutomationScheduler.getStatus', () => {
  it('reports caps, window membership and paused reason', async () => {
    const { scheduler } = makeScheduler({
      settings: {
        [SETTING_KEYS.linkedinAutomationEnabled]: 'false',
        [SETTING_KEYS.linkedinAutomationPausedReason]: 'connect for contact 3: [checkpoint] captcha',
      },
      counts: { linkedin_connect_sent: 1, linkedin_dm_sent: 2 },
    });

    const status = await scheduler.getStatus();

    expect(status.enabled).toBe(false);
    expect(status.pausedReason).toMatch(/captcha/);
    expect(status.withinWindow).toBe(true); // fixture clock = 12:00
    expect(status.caps.connects).toMatchObject({
      usedToday: 1,
      dayLimit: 2,
      usedThisWeek: 1,
      weekLimit: 5,
    });
    expect(status.caps.dms).toMatchObject({ usedToday: 2, dayLimit: 2 });
  });

  it('maps empty paused reason to null', async () => {
    const { scheduler } = makeScheduler();

    const status = await scheduler.getStatus();

    expect(status.pausedReason).toBeNull();
  });
});

describe('pause()', () => {
  it('writes the kill switch and the user-supplied reason', async () => {
    const { scheduler, store } = makeScheduler();

    await scheduler.pause('stepping away for the week');

    expect(store.get(SETTING_KEYS.linkedinAutomationEnabled)).toBe('false');
    expect(store.get(SETTING_KEYS.linkedinAutomationPausedReason)).toBe(
      'stepping away for the week',
    );
  });
});

describe('tryRunOnce() — single-flight (8.9 drill regression)', () => {
  it('a second tick while one is in flight returns null and executes nothing', async () => {
    // Live finding: the timer tick and a manual dev-endpoint tick raced,
    // each selected the same due contact, and the log got a duplicate
    // connect_sent (events 369/370). tryRunOnce is the shared guard.
    const { scheduler } = makeScheduler();
    let executions = 0;
    let releaseAction: () => void = () => undefined;
    const actionGate = new Promise<void>((resolve) => {
      releaseAction = resolve;
    });
    scheduler.registerProvider(
      providerOf('connect', async () =>
        makeAction('connect', async () => {
          executions += 1;
          await actionGate; // hold the first tick mid-execute
          return { outcome: 'ok', reason: 'sent' };
        }),
      ),
    );

    const first = scheduler.tryRunOnce();
    // Give the first tick a beat to enter execute() and set the guard.
    await new Promise((r) => setImmediate(r));
    const second = await scheduler.tryRunOnce();

    expect(second).toBeNull();
    expect(executions).toBe(1);

    releaseAction();
    const firstResult = await first;
    expect(firstResult?.kind).toBe('executed');

    // Guard released — the next tick runs normally.
    const third = await scheduler.tryRunOnce();
    expect(third).not.toBeNull();
    expect(executions).toBe(2);
  });
});
