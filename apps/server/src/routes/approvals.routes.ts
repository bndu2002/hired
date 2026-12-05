/**
 * Approvals routes — the D11 human gate's HTTP surface (tasks.md § 8.6).
 *
 *   POST /api/approvals/:contactId/approve-dm   body { text }
 *     → 200 { ok: true, from, to }         approved; scheduler will send
 *     → 404 contact_not_found
 *     → 409 already_approved | illegal_state
 *
 * Thin per coding-standards: validate → service → shape response.
 */

import { type Router as RouterType, Router } from 'express';
import { z } from 'zod';
import { approveDm } from '../services/approvals.js';

export const approvalsRouter: RouterType = Router();

const approveDmBodySchema = z.object({
  // A LinkedIn DM caps out around 8000 chars; 1 min keeps empty approvals out.
  text: z.string().min(1).max(8000),
});

const contactIdSchema = z.coerce.number().int().positive();

approvalsRouter.post('/:contactId/approve-dm', async (req, res, next) => {
  try {
    const contactId = contactIdSchema.safeParse(req.params['contactId']);
    if (!contactId.success) {
      res.status(400).json({ error: 'invalid_contact_id' });
      return;
    }
    const body = approveDmBodySchema.safeParse(req.body ?? {});
    if (!body.success) {
      res
        .status(400)
        .json({ error: 'invalid_payload', details: body.error.flatten() });
      return;
    }

    const result = await approveDm({
      contactId: contactId.data,
      text: body.data.text,
    });

    switch (result.status) {
      case 'ok':
        res.json({ ok: true, from: result.from, to: result.to });
        return;
      case 'contact_not_found':
        res.status(404).json({ error: 'contact_not_found' });
        return;
      case 'already_approved':
      case 'illegal_state':
        res.status(409).json({
          error: result.status,
          currentStatus: result.currentStatus,
        });
        return;
    }
  } catch (err) {
    next(err);
  }
});
