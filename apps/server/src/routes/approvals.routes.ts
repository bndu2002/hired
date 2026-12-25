/**
 * Approvals routes — the D11 human gate's HTTP surface (tasks.md § 8.6).
 *
 *   POST /api/approvals/:contactId/approve-dm        body { text }
 *     → 200 { ok: true, from, to }         approved; scheduler will send
 *     → 404 contact_not_found
 *     → 409 already_approved | illegal_state
 *
 *   POST /api/approvals/:contactId/approve-followup  body { text }
 *   POST /api/approvals/:contactId/dismiss-followup  (no body)
 *     → 200 { ok: true } | 404 | 409 illegal_state (§ 8.7 — follow-ups are
 *       event-tracked; neither call changes the contact's status)
 *
 * Thin per coding-standards: validate → service → shape response.
 */

import { type Router as RouterType, Router } from 'express';
import { z } from 'zod';
import { approveDm } from '../services/approvals.js';
import { approveNudge, dismissNudge } from '../services/conversationNudge.js';
import { approveFollowup, dismissFollowup } from '../services/followups.js';

export const approvalsRouter: RouterType = Router();

const approveDmBodySchema = z.object({
  // A LinkedIn DM caps out around 8000 chars; 1 min keeps empty approvals out.
  text: z.string().min(1).max(8000),
  // Also send the resume as a follow-on file message (resume feature).
  attachResume: z.boolean().optional(),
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
      attachResume: body.data.attachResume,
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

// ─── follow-ups (§ 8.7) ─────────────────────────────────────────────────────

approvalsRouter.post('/:contactId/approve-followup', async (req, res, next) => {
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

    const result = await approveFollowup({
      contactId: contactId.data,
      text: body.data.text,
    });
    switch (result.status) {
      case 'ok':
        res.json({ ok: true });
        return;
      case 'contact_not_found':
        res.status(404).json({ error: 'contact_not_found' });
        return;
      case 'illegal_state':
        res.status(409).json({
          error: 'illegal_state',
          lifecycle: result.lifecycle,
          currentStatus: result.linkedinStatus,
        });
        return;
    }
  } catch (err) {
    next(err);
  }
});

approvalsRouter.post('/:contactId/dismiss-followup', async (req, res, next) => {
  try {
    const contactId = contactIdSchema.safeParse(req.params['contactId']);
    if (!contactId.success) {
      res.status(400).json({ error: 'invalid_contact_id' });
      return;
    }

    const result = await dismissFollowup({ contactId: contactId.data });
    switch (result.status) {
      case 'ok':
        res.json({ ok: true });
        return;
      case 'contact_not_found':
        res.status(404).json({ error: 'contact_not_found' });
        return;
      case 'illegal_state':
        res.status(409).json({
          error: 'illegal_state',
          lifecycle: result.lifecycle,
          currentStatus: result.linkedinStatus,
        });
        return;
    }
  } catch (err) {
    next(err);
  }
});

// ─── conversation nudges (Dec 25 2026) ──────────────────────────────────────

approvalsRouter.post('/:contactId/approve-nudge', async (req, res, next) => {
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

    const result = await approveNudge({
      contactId: contactId.data,
      text: body.data.text,
    });
    switch (result.status) {
      case 'ok':
        res.json({ ok: true });
        return;
      case 'contact_not_found':
        res.status(404).json({ error: 'contact_not_found' });
        return;
      case 'illegal_state':
        res.status(409).json({
          error: 'illegal_state',
          lifecycle: result.lifecycle,
          currentStatus: result.linkedinStatus,
        });
        return;
    }
  } catch (err) {
    next(err);
  }
});

approvalsRouter.post('/:contactId/dismiss-nudge', async (req, res, next) => {
  try {
    const contactId = contactIdSchema.safeParse(req.params['contactId']);
    if (!contactId.success) {
      res.status(400).json({ error: 'invalid_contact_id' });
      return;
    }

    const result = await dismissNudge({ contactId: contactId.data });
    switch (result.status) {
      case 'ok':
        res.json({ ok: true });
        return;
      case 'contact_not_found':
        res.status(404).json({ error: 'contact_not_found' });
        return;
      case 'illegal_state':
        res.status(409).json({
          error: 'illegal_state',
          lifecycle: result.lifecycle,
          currentStatus: result.linkedinStatus,
        });
        return;
    }
  } catch (err) {
    next(err);
  }
});
