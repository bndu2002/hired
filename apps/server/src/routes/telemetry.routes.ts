/**
 * Dashboard telemetry routes (Phase 6.3 / 6.4).
 *
 *   GET /api/daily-cap          → { used, max }   (D6 — the run cap the
 *       orchestrator already enforces; this is the read for the top bar)
 *
 *   GET /api/provider-credits   → [{ name, kind, creditsRemaining }]
 *       Live self-report via each adapter's `estimateCreditsRemaining()`
 *       (spec deviation, noted in tasks.md: the spec's `provider_credits`
 *       usage-estimate table is skipped — adapters query their providers'
 *       own usage endpoints, which is truth rather than an estimate).
 *       Each adapter call is timeboxed and failures read as null
 *       ("unknown"); the result is cached for 10 minutes so opening the
 *       dashboard doesn't hammer three external usage APIs.
 */

import { type Router as RouterType, Router } from 'express';
import { DAILY_RUN_CAP } from '../core/constants.js';
import * as dailyLogRepo from '../db/repositories/dailyLog.repo.js';
import { logger } from '../logger.js';
import {
  discoveryRegistry,
  emailFinderRegistry,
  emailVerifierRegistry,
} from '../services/providerRegistry.js';

export const telemetryRouter: RouterType = Router();

// ─── GET /api/daily-cap ─────────────────────────────────────────────────────

telemetryRouter.get('/daily-cap', async (_req, res, next) => {
  try {
    const used = await dailyLogRepo.currentUsage();
    res.json({ used, max: DAILY_RUN_CAP });
  } catch (err) {
    next(err);
  }
});

// ─── GET /api/provider-credits ──────────────────────────────────────────────

export interface ProviderCreditView {
  readonly name: string;
  readonly kind: 'discovery' | 'email_finder' | 'email_verifier';
  readonly creditsRemaining: number | null;
}

const CREDITS_CACHE_MS = 10 * 60_000;
const PER_ADAPTER_TIMEOUT_MS = 5_000;

let creditsCache: { at: number; data: ProviderCreditView[] } | null = null;

async function withTimeout<T>(p: Promise<T>, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), PER_ADAPTER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function collectCredits(): Promise<ProviderCreditView[]> {
  const groups: Array<{
    kind: ProviderCreditView['kind'];
    adapters: readonly { name: string; estimateCreditsRemaining(): Promise<number | null> }[];
  }> = [
    { kind: 'discovery', adapters: await discoveryRegistry.fallbackChain() },
    { kind: 'email_finder', adapters: await emailFinderRegistry.fallbackChain() },
    { kind: 'email_verifier', adapters: await emailVerifierRegistry.fallbackChain() },
  ];

  const out: ProviderCreditView[] = [];
  for (const group of groups) {
    for (const adapter of group.adapters) {
      const creditsRemaining = await withTimeout(
        adapter.estimateCreditsRemaining().catch((err: unknown) => {
          logger.debug({ err, adapter: adapter.name }, 'credits estimate failed');
          return null;
        }),
        null,
      );
      out.push({ name: adapter.name, kind: group.kind, creditsRemaining });
    }
  }
  return out;
}

telemetryRouter.get('/provider-credits', async (_req, res, next) => {
  try {
    if (creditsCache && Date.now() - creditsCache.at < CREDITS_CACHE_MS) {
      res.json({ providers: creditsCache.data, cachedAt: new Date(creditsCache.at).toISOString() });
      return;
    }
    const data = await collectCredits();
    creditsCache = { at: Date.now(), data };
    res.json({ providers: data, cachedAt: new Date(creditsCache.at).toISOString() });
  } catch (err) {
    next(err);
  }
});
