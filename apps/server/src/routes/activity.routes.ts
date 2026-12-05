/**
 * Activity routes — the HTTP surface the My Activity page consumes.
 *
 *   GET  /api/activity    → { tabCounts, runs: [...] }
 *
 * One endpoint, one shape, everything up-front. Filters (search, status,
 * date range) are applied client-side in v1 (my-activity-brief.md § v1
 * scope cut). When data volumes grow past ~100 runs we'll add query
 * params + server-side pushdown; profile first, optimize later.
 */

import { type Router as RouterType, Router } from 'express';
import { z } from 'zod';
import * as runRepo from '../db/repositories/run.repo.js';
import * as activityService from '../services/activity.js';

export const activityRouter: RouterType = Router();

activityRouter.get('/', async (_req, res, next) => {
  try {
    const result = await activityService.listActivity();
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// ─── PATCH /api/activity/:runId — toggle the interview flag (Phase 6.2) ─────

const patchBodySchema = z.object({ markedAsInterview: z.boolean() });
const runIdSchema = z.coerce.number().int().positive();

activityRouter.patch('/:runId', async (req, res, next) => {
  try {
    const runId = runIdSchema.safeParse(req.params['runId']);
    if (!runId.success) {
      res.status(400).json({ error: 'invalid_run_id' });
      return;
    }
    const body = patchBodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      res
        .status(400)
        .json({ error: 'invalid_payload', details: body.error.flatten() });
      return;
    }
    const updated = await runRepo.updateMarkedAsInterview(
      runId.data,
      body.data.markedAsInterview,
    );
    if (!updated) {
      res.status(404).json({ error: 'run_not_found' });
      return;
    }
    res.json({ ok: true, runId: runId.data, markedAsInterview: body.data.markedAsInterview });
  } catch (err) {
    next(err);
  }
});
