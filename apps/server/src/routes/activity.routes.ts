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
import { makeEvent } from '../core/events.js';
import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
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

// ─── POST /api/activity/contacts/:contactId/thread-watch ────────────────────
// Manual thread-watch override (Dec 25 2026): latest user toggle beats the
// auto rules in both directions. Appends `thread_watch_set { via:'user' }`.

const watchBodySchema = z.object({ on: z.boolean() });
const contactIdSchema = z.coerce.number().int().positive();

activityRouter.post(
  '/contacts/:contactId/thread-watch',
  async (req, res, next) => {
    try {
      const contactId = contactIdSchema.safeParse(req.params['contactId']);
      if (!contactId.success) {
        res.status(400).json({ error: 'invalid_contact_id' });
        return;
      }
      const body = watchBodySchema.safeParse(req.body ?? {});
      if (!body.success) {
        res
          .status(400)
          .json({ error: 'invalid_payload', details: body.error.flatten() });
        return;
      }
      const contact = await contactRepo.getById(contactId.data);
      if (!contact) {
        res.status(404).json({ error: 'contact_not_found' });
        return;
      }
      if (contact.linkedinStatus !== 'REPLIED') {
        res.status(409).json({
          error: 'illegal_state',
          currentStatus: contact.linkedinStatus,
          message: 'thread watching applies to REPLIED contacts only',
        });
        return;
      }
      await eventRepo.append(
        contact.id,
        makeEvent('thread_watch_set', { on: body.data.on, via: 'user' }),
      );
      res.status(202).json({ contactId: contact.id, on: body.data.on });
    } catch (err) {
      next(err);
    }
  },
);

// ─── POST /api/activity/contacts/:contactId/reply ────────────────────────────
// Phase 9 assisted reply: she authors the exact text, the agent delivers it
// into the stored thread. No cap impact; kill switch respected.

const replyBodySchema = z.object({ text: z.string().min(1).max(4000) });

activityRouter.post('/contacts/:contactId/reply', async (req, res, next) => {
  try {
    const contactId = contactIdSchema.safeParse(req.params['contactId']);
    if (!contactId.success) {
      res.status(400).json({ error: 'invalid_contact_id' });
      return;
    }
    const body = replyBodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      res
        .status(400)
        .json({ error: 'invalid_payload', details: body.error.flatten() });
      return;
    }

    const { sendAssistedReply } = await import('../services/assistedReply.js');
    const result = await sendAssistedReply({
      contactId: contactId.data,
      text: body.data.text,
    });
    switch (result.status) {
      case 'sent':
        res.status(202).json({ contactId: result.contactId, sent: true });
        return;
      case 'contact_not_found':
        res.status(404).json({ error: 'contact_not_found' });
        return;
      case 'illegal_state':
        res.status(409).json({ error: 'illegal_state', reason: result.reason });
        return;
      case 'automation_paused':
        res
          .status(409)
          .json({ error: 'automation_paused', reason: result.reason });
        return;
      case 'send_failed':
        res.status(502).json({ error: 'send_failed', reason: result.reason });
        return;
      default: {
        const _exhaustive: never = result;
        void _exhaustive;
        res.status(500).json({ error: 'internal_error' });
        return;
      }
    }
  } catch (err) {
    next(err);
  }
});

// ─── POST /api/activity/contacts/:contactId/suggest-reply ───────────────────
// On-demand LLM draft of the next reply, from the stored thread. A
// suggestion only: lands in the editable composer, sends nothing.

activityRouter.post(
  '/contacts/:contactId/suggest-reply',
  async (req, res, next) => {
    try {
      const contactId = contactIdSchema.safeParse(req.params['contactId']);
      if (!contactId.success) {
        res.status(400).json({ error: 'invalid_contact_id' });
        return;
      }
      const { suggestReply } = await import('../services/conversationSuggest.js');
      const result = await suggestReply(contactId.data);
      switch (result.status) {
        case 'ok':
          res.json({ contactId: result.contactId, suggestion: result.suggestion });
          return;
        case 'contact_not_found':
          res.status(404).json({ error: 'contact_not_found' });
          return;
        case 'illegal_state':
          res.status(409).json({ error: 'illegal_state', reason: result.reason });
          return;
        case 'unavailable':
          res.status(502).json({ error: 'unavailable', reason: result.reason });
          return;
        default: {
          const _exhaustive: never = result;
          void _exhaustive;
          res.status(500).json({ error: 'internal_error' });
          return;
        }
      }
    } catch (err) {
      next(err);
    }
  },
);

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
