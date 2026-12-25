/**
 * Outreach expiry sweep (D11 lifecycle hygiene, Dec 2026).
 *
 * Stops the poller spending page visits on long shots, so the rotation
 * pool only ever holds live prospects:
 *
 *   CONNECT_SENT  — invite unaccepted for `linkedin.expire.connect_after_days`
 *                   (seeded 30, per spec § 6 "30 days silent → DECLINED")
 *   DM_SENT       — no reply for `linkedin.expire.reply_after_days`
 *                   (seeded 14) counted from the LAST outbound message
 *                   (DM or follow-up), and only once the follow-up flow
 *                   has finished (sent or dismissed) — a contact whose
 *                   follow-up is still drafting/awaiting approval is never
 *                   expired out from under it.
 *
 * Both flip to DECLINED via an `outreach_expired { reason, afterDays }`
 * event. DECLINED is deliberately resurrectable: the state machine accepts
 * a late acceptance (DECLINED → CONNECTED) or late reply (DECLINED →
 * REPLIED), which the Gmail notification path still catches passively —
 * expiry stops ACTIVE polling, it never loses a real signal.
 *
 * Pure DB work; runs as a pass of the poller cycle.
 */

import type { AppEvent, EventRow, LinkedinStatus } from '@hired/types';
import { makeEvent } from '../core/events.js';
import {
  canApplyLinkedinEvent,
  nextLinkedinStatus,
} from '../core/stateMachines.js';
import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import * as settingRepo from '../db/repositories/setting.repo.js';
import { logger } from '../logger.js';
import { lifecyclesFor, type FollowupLifecycle } from './followups.js';
import { SETTING_KEYS } from './settingsSeeder.js';

const DEFAULT_CONNECT_AFTER_DAYS = 30;
const DEFAULT_REPLY_AFTER_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

// ─── injectable deps ─────────────────────────────────────────────────────────

export interface ExpiryDeps {
  readonly getSetting: (key: string) => Promise<string | null>;
  readonly listByLinkedinStatus: (
    status: LinkedinStatus,
  ) => Promise<readonly { id: number }[]>;
  readonly listEvents: (
    contactIds: readonly number[],
    types: readonly string[],
  ) => Promise<EventRow[]>;
  readonly getLifecycles: (
    contactIds: readonly number[],
  ) => Promise<Map<number, FollowupLifecycle>>;
  readonly appendEvent: (contactId: number, event: AppEvent) => Promise<unknown>;
  readonly updateLinkedinStatus: (
    contactId: number,
    status: LinkedinStatus,
  ) => Promise<void>;
}

function defaultDeps(): ExpiryDeps {
  return {
    getSetting: async (key) => (await settingRepo.get(key))?.value ?? null,
    listByLinkedinStatus: contactRepo.listByLinkedinStatus,
    listEvents: eventRepo.listByContactsAndTypes,
    getLifecycles: lifecyclesFor,
    appendEvent: (contactId, event) => eventRepo.append(contactId, event),
    updateLinkedinStatus: contactRepo.updateLinkedinStatus,
  };
}

async function readDays(
  deps: ExpiryDeps,
  key: string,
  fallback: number,
): Promise<number> {
  const raw = await deps.getSetting(key);
  const n = raw === null ? NaN : Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Latest created_at per contact across the given rows (chronological). */
function latestByContact(rows: readonly EventRow[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const row of rows) out.set(row.contactId, row.createdAt); // last wins
  return out;
}

async function expire(
  deps: ExpiryDeps,
  contactId: number,
  currentStatus: LinkedinStatus,
  reason: 'connect_not_accepted' | 'no_reply',
  afterDays: number,
): Promise<boolean> {
  const event = makeEvent('outreach_expired', { reason, afterDays });
  if (!canApplyLinkedinEvent(currentStatus, event)) return false;
  const next = nextLinkedinStatus(currentStatus, event);
  if (next === currentStatus) return false;
  await deps.appendEvent(contactId, event);
  await deps.updateLinkedinStatus(contactId, next);
  logger.info(
    { contactId, reason, afterDays },
    'outreach expiry: contact expired — polling stops (resurrectable on a late signal)',
  );
  return true;
}

// ─── the sweep ───────────────────────────────────────────────────────────────

export interface ExpirySweepResult {
  readonly connectsExpired: number;
  readonly repliesExpired: number;
}

export async function sweepExpiredOutreach(
  now = new Date(),
  overrides?: Partial<ExpiryDeps>,
): Promise<ExpirySweepResult> {
  const deps: ExpiryDeps = { ...defaultDeps(), ...overrides };
  const nowMs = now.getTime();

  // ── pass 1: unaccepted invites ──
  let connectsExpired = 0;
  const pendingConnects = await deps.listByLinkedinStatus('CONNECT_SENT');
  if (pendingConnects.length > 0) {
    const connectDays = await readDays(
      deps,
      SETTING_KEYS.linkedinExpireConnectAfterDays,
      DEFAULT_CONNECT_AFTER_DAYS,
    );
    const sentAt = latestByContact(
      await deps.listEvents(
        pendingConnects.map((c) => c.id),
        ['linkedin_connect_sent'],
      ),
    );
    for (const contact of pendingConnects) {
      const at = sentAt.get(contact.id);
      if (!at) continue; // cache drift — the poller logs these elsewhere
      if (nowMs - new Date(at).getTime() < connectDays * DAY_MS) continue;
      if (
        await expire(deps, contact.id, 'CONNECT_SENT', 'connect_not_accepted', connectDays)
      ) {
        connectsExpired += 1;
      }
    }
  }

  // ── pass 2: silent conversations ──
  let repliesExpired = 0;
  const dmSent = await deps.listByLinkedinStatus('DM_SENT');
  if (dmSent.length > 0) {
    const replyDays = await readDays(
      deps,
      SETTING_KEYS.linkedinExpireReplyAfterDays,
      DEFAULT_REPLY_AFTER_DAYS,
    );
    const ids = dmSent.map((c) => c.id);
    const lifecycles = await deps.getLifecycles(ids);
    const lastOutbound = latestByContact(
      await deps.listEvents(ids, ['linkedin_dm_sent', 'followup_sent']),
    );
    for (const contact of dmSent) {
      const lifecycle = lifecycles.get(contact.id);
      // The follow-up flow must be FINISHED before silence can expire the
      // contact: 'exhausted' (both rounds sent, Dec 25 2026) or 'dismissed'.
      // Anything earlier ('none' = a round not yet due, 'drafted'/'approved'
      // = still in the human gate) keeps waiting.
      if (lifecycle?.state !== 'exhausted' && lifecycle?.state !== 'dismissed') {
        continue;
      }
      const at = lastOutbound.get(contact.id);
      if (!at) continue;
      if (nowMs - new Date(at).getTime() < replyDays * DAY_MS) continue;
      if (await expire(deps, contact.id, 'DM_SENT', 'no_reply', replyDays)) {
        repliesExpired += 1;
      }
    }
  }

  return { connectsExpired, repliesExpired };
}
