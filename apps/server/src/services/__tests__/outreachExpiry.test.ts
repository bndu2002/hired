/**
 * Expiry sweep tests (lifecycle hygiene): the 30-day connect window, the
 * 14-days-since-last-outbound reply window, the finished-follow-up guard,
 * and settings overrides.
 */

import { describe, expect, it } from 'vitest';
import type { AppEvent, EventRow, LinkedinStatus } from '@hired/types';
import type { FollowupLifecycle } from '../followups.js';
import { sweepExpiredOutreach, type ExpiryDeps } from '../outreachExpiry.js';
import { SETTING_KEYS } from '../settingsSeeder.js';

const NOW = new Date('2026-12-06T12:00:00.000Z');

function daysAgo(n: number): string {
  return new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();
}

let eventId = 0;
function row(
  contactId: number,
  eventType: EventRow['eventType'],
  createdAt: string,
): EventRow {
  eventId += 1;
  return { id: eventId, contactId, eventType, payload: {}, createdAt };
}

interface FixtureOptions {
  connectSent?: Array<{ id: number; sentAt: string }>;
  dmSent?: Array<{
    id: number;
    lastOutboundAt: string;
    lifecycle: FollowupLifecycle['state'];
  }>;
  settings?: Record<string, string>;
}

function makeFixture(options: FixtureOptions) {
  const statuses = new Map<number, LinkedinStatus>();
  const events: Array<{ contactId: number; event: AppEvent }> = [];
  const connectRows = options.connectSent ?? [];
  const dmRows = options.dmSent ?? [];
  for (const c of connectRows) statuses.set(c.id, 'CONNECT_SENT');
  for (const c of dmRows) statuses.set(c.id, 'DM_SENT');

  const deps: Partial<ExpiryDeps> = {
    getSetting: async (key) => options.settings?.[key] ?? null,
    listByLinkedinStatus: async (status) =>
      [...statuses.entries()]
        .filter(([, s]) => s === status)
        .map(([id]) => ({ id })),
    listEvents: async (ids, types) => {
      const out: EventRow[] = [];
      if (types.includes('linkedin_connect_sent')) {
        for (const c of connectRows) {
          if (ids.includes(c.id)) out.push(row(c.id, 'linkedin_connect_sent', c.sentAt));
        }
      }
      if (types.includes('linkedin_dm_sent')) {
        for (const c of dmRows) {
          if (ids.includes(c.id)) out.push(row(c.id, 'linkedin_dm_sent', c.lastOutboundAt));
        }
      }
      return out;
    },
    getLifecycles: async (ids) => {
      const out = new Map<number, FollowupLifecycle>();
      for (const c of dmRows) {
        if (!ids.includes(c.id)) continue;
        out.set(
          c.id,
          c.lifecycle === 'exhausted'
            ? { state: 'exhausted' }
            : c.lifecycle === 'dismissed'
              ? { state: 'dismissed' }
              : c.lifecycle === 'approved'
                ? { state: 'approved', approvedText: 'x', round: 1 }
                : c.lifecycle === 'drafted'
                  ? { state: 'drafted', renderedBody: 'x', dueAt: 'y', round: 1 }
                  : { state: 'none', lastDmSentAt: null, roundsSent: 0, lastFollowupSentAt: null },
        );
      }
      return out;
    },
    appendEvent: async (contactId, event) => {
      events.push({ contactId, event });
    },
    updateLinkedinStatus: async (contactId, status) => {
      statuses.set(contactId, status);
    },
  };
  return { deps, statuses, events };
}

// ─── tests ──────────────────────────────────────────────────────────────────

describe('sweepExpiredOutreach — unaccepted connects', () => {
  it('expires a connect past 30 days; leaves a fresher one alone', async () => {
    const f = makeFixture({
      connectSent: [
        { id: 1, sentAt: daysAgo(31) },
        { id: 2, sentAt: daysAgo(29) },
      ],
    });

    const result = await sweepExpiredOutreach(NOW, f.deps);

    expect(result.connectsExpired).toBe(1);
    expect(f.statuses.get(1)).toBe('DECLINED');
    expect(f.statuses.get(2)).toBe('CONNECT_SENT');
    expect(f.events).toEqual([
      {
        contactId: 1,
        event: {
          type: 'outreach_expired',
          payload: { reason: 'connect_not_accepted', afterDays: 30 },
        },
      },
    ]);
  });

  it('honors a custom connect window from settings', async () => {
    const f = makeFixture({
      connectSent: [{ id: 1, sentAt: daysAgo(8) }],
      settings: { [SETTING_KEYS.linkedinExpireConnectAfterDays]: '7' },
    });

    expect((await sweepExpiredOutreach(NOW, f.deps)).connectsExpired).toBe(1);
    expect(f.events[0]?.event.payload).toMatchObject({ afterDays: 7 });
  });
});

describe('sweepExpiredOutreach — silent conversations', () => {
  it('expires after 14 silent days once the follow-up flow finished', async () => {
    const f = makeFixture({
      dmSent: [
        { id: 1, lastOutboundAt: daysAgo(15), lifecycle: 'exhausted' },
        { id: 2, lastOutboundAt: daysAgo(15), lifecycle: 'dismissed' },
        { id: 3, lastOutboundAt: daysAgo(13), lifecycle: 'exhausted' }, // too fresh
      ],
    });

    const result = await sweepExpiredOutreach(NOW, f.deps);

    expect(result.repliesExpired).toBe(2);
    expect(f.statuses.get(1)).toBe('DECLINED');
    expect(f.statuses.get(2)).toBe('DECLINED');
    expect(f.statuses.get(3)).toBe('DM_SENT');
    expect(
      f.events.every(
        (e) =>
          e.event.type === 'outreach_expired' &&
          e.event.payload.reason === 'no_reply',
      ),
    ).toBe(true);
  });

  it.each(['none', 'drafted', 'approved'] as const)(
    'a contact whose follow-up is %s is NEVER expired (flow unfinished)',
    async (lifecycle) => {
      const f = makeFixture({
        dmSent: [{ id: 1, lastOutboundAt: daysAgo(60), lifecycle }],
      });

      expect((await sweepExpiredOutreach(NOW, f.deps)).repliesExpired).toBe(0);
      expect(f.statuses.get(1)).toBe('DM_SENT');
    },
  );

  it('malformed settings fall back to the defaults', async () => {
    const f = makeFixture({
      dmSent: [{ id: 1, lastOutboundAt: daysAgo(15), lifecycle: 'exhausted' }],
      settings: { [SETTING_KEYS.linkedinExpireReplyAfterDays]: 'banana' },
    });

    expect((await sweepExpiredOutreach(NOW, f.deps)).repliesExpired).toBe(1);
    expect(f.events[0]?.event.payload).toMatchObject({ afterDays: 14 });
  });

  it('empty pools → zero work, zero reads', async () => {
    const f = makeFixture({});
    expect(await sweepExpiredOutreach(NOW, f.deps)).toEqual({
      connectsExpired: 0,
      repliesExpired: 0,
    });
  });
});
