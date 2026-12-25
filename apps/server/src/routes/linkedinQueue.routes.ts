/**
 * LinkedIn Queue routes — the HTTP surface Phase 5's Queue UI consumes.
 *
 *   GET  /api/linkedin-queue             → { connect: [...], dm: [...] }
 *   POST /api/linkedin-queue/mark-sent   → body { contactId, kind }
 *                                           202 on ok, 404 on not_found,
 *                                           409 on already_sent / illegal_state
 *
 * The route layer is thin: Zod-validate input, call the service, map the
 * service's discriminated result to the right HTTP code. All business
 * logic lives in `services/linkedinQueue.ts`.
 */

import { type Router as RouterType, Router } from 'express';
import { z } from 'zod';
import { logger } from '../logger.js';
import { listNudgeQueue } from '../services/conversationNudge.js';
import { listFollowupQueue } from '../services/followups.js';
import * as linkedinQueue from '../services/linkedinQueue.js';

export const linkedinQueueRouter: RouterType = Router();

// ─── GET /api/linkedin-queue ────────────────────────────────────────────────

linkedinQueueRouter.get('/', async (_req, res, next) => {
  try {
    const [connect, dm, approvedDm, followups, needsReview, unverifiedSends, nudges] =
      await Promise.all([
        linkedinQueue.listConnect(),
        linkedinQueue.listDm(),
        linkedinQueue.listApprovedDm(),
        listFollowupQueue(),
        linkedinQueue.listNeedsReview(),
        linkedinQueue.listUnverifiedSends(),
        listNudgeQueue(),
      ]);
    res.json({
      connect,
      dm,
      approvedDm,
      followupDrafts: followups.drafts,
      approvedFollowups: followups.approved,
      needsReview,
      unverifiedSends,
      nudgeDrafts: nudges.drafts,
      approvedNudges: nudges.approved,
    });
  } catch (err) {
    next(err);
  }
});

// ─── POST /api/linkedin-queue/mark-sent ────────────────────────────────────

const markSentBody = z.object({
  contactId: z.number().int().positive(),
  kind: z.enum(['connect', 'dm']),
});

linkedinQueueRouter.post('/mark-sent', async (req, res, next) => {
  try {
    const parsed = markSentBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'invalid_payload',
        details: parsed.error.flatten(),
      });
      return;
    }

    const result = await linkedinQueue.markSent(parsed.data);

    switch (result.status) {
      case 'ok':
        // 202 Accepted — the state transition landed, but the "real"
        // action (the Connect click or DM send) happened on LinkedIn
        // outside our control. 202 is a better fit than 200 OK for
        // "we've recorded the user's claim that they sent it".
        res.status(202).json({
          contactId: result.contactId,
          kind: result.kind,
          statusChange: { from: result.from, to: result.to },
        });
        return;

      case 'contact_not_found':
        res.status(404).json({
          error: 'contact_not_found',
          contactId: result.contactId,
        });
        return;

      case 'already_sent':
        // 409 Conflict — current state is incompatible with the request
        // (the client thinks there's work to do; the server disagrees).
        // Idempotent from the user's perspective, so the UI can treat
        // this the same as 'ok' for display purposes.
        res.status(409).json({
          error: 'already_sent',
          contactId: result.contactId,
          kind: result.kind,
          currentStatus: result.currentStatus,
        });
        return;

      case 'illegal_state':
        res.status(409).json({
          error: 'illegal_state',
          contactId: result.contactId,
          kind: result.kind,
          currentStatus: result.currentStatus,
          message: `cannot mark ${result.kind} sent from status ${result.currentStatus}`,
        });
        return;

      default: {
        // Exhaustiveness check — TypeScript proves this is unreachable.
        const _exhaustive: never = result;
        void _exhaustive;
        logger.error({ result }, 'unhandled MarkSentResult status');
        res.status(500).json({ error: 'internal_error' });
        return;
      }
    }
  } catch (err) {
    next(err);
  }
});

// ─── POST /api/linkedin-queue/skip ─────────────────────────────────────────

const skipBody = z.object({
  contactId: z.number().int().positive(),
  // v1: DM only. If a Connect-side Skip CTA is ever added, extend the enum.
  // Kept as an enum (not a literal) so the client is forced to send a
  // discriminator — matches the mark-sent shape and leaves the extension
  // path open.
  kind: z.enum(['dm']),
});

linkedinQueueRouter.post('/skip', async (req, res, next) => {
  try {
    const parsed = skipBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'invalid_payload',
        details: parsed.error.flatten(),
      });
      return;
    }

    const result = await linkedinQueue.markSkipped(parsed.data);

    switch (result.status) {
      case 'ok':
        // 202 Accepted — same semantics as mark-sent: we recorded a
        // user-driven state change (nothing hit LinkedIn's servers).
        res.status(202).json({
          contactId: result.contactId,
          kind: result.kind,
          statusChange: { from: result.from, to: result.to },
        });
        return;

      case 'contact_not_found':
        res.status(404).json({
          error: 'contact_not_found',
          contactId: result.contactId,
        });
        return;

      case 'already_skipped':
        // 409 Conflict — same shape as already_sent. UI treats this as a
        // no-op success (invalidate the queue, the row's already gone).
        res.status(409).json({
          error: 'already_skipped',
          contactId: result.contactId,
          kind: result.kind,
          currentStatus: result.currentStatus,
        });
        return;

      case 'illegal_state':
        res.status(409).json({
          error: 'illegal_state',
          contactId: result.contactId,
          kind: result.kind,
          currentStatus: result.currentStatus,
          message: `cannot skip ${result.kind} from status ${result.currentStatus}`,
        });
        return;

      default: {
        const _exhaustive: never = result;
        void _exhaustive;
        logger.error({ result }, 'unhandled MarkSkippedResult status');
        res.status(500).json({ error: 'internal_error' });
        return;
      }
    }
  } catch (err) {
    next(err);
  }
});

// ─── POST /api/linkedin-queue/requeue-connect ──────────────────────────────
// Put an unverified send back in the connect queue (reconciliation found
// no pending invite on LinkedIn's Sent ledger): appends skip_reverted →
// CONNECT_DRAFTED so a fresh invitation goes out.

const requeueConnectBody = z.object({
  contactId: z.number().int().positive(),
});

linkedinQueueRouter.post('/requeue-connect', async (req, res, next) => {
  try {
    const parsed = requeueConnectBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'invalid_payload',
        details: parsed.error.flatten(),
      });
      return;
    }

    const result = await linkedinQueue.requeueConnect(parsed.data.contactId);

    switch (result.status) {
      case 'ok':
        res.status(202).json({ contactId: result.contactId, from: result.from });
        return;
      case 'contact_not_found':
        res.status(404).json({
          error: 'contact_not_found',
          contactId: result.contactId,
        });
        return;
      case 'illegal_state':
        res.status(409).json({
          error: 'illegal_state',
          contactId: result.contactId,
          currentStatus: result.currentStatus,
        });
        return;
      default: {
        const _exhaustive: never = result;
        void _exhaustive;
        logger.error({ result }, 'unhandled RequeueConnectResult status');
        res.status(500).json({ error: 'internal_error' });
        return;
      }
    }
  } catch (err) {
    next(err);
  }
});

// ─── POST /api/linkedin-queue/draft-anyway ─────────────────────────────────
// User overrides a recorded employer mismatch (needs-review list): draft
// the DM despite the profile naming a different current employer. The
// draft event carries employerCheck:'override' for the approval card.

const draftAnywayBody = z.object({
  contactId: z.number().int().positive(),
});

linkedinQueueRouter.post('/draft-anyway', async (req, res, next) => {
  try {
    const parsed = draftAnywayBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'invalid_payload',
        details: parsed.error.flatten(),
      });
      return;
    }

    const result = await linkedinQueue.draftAnyway(parsed.data.contactId);

    switch (result.status) {
      case 'ok':
        res.status(202).json({
          contactId: result.contactId,
          renderedBody: result.renderedBody,
        });
        return;
      case 'contact_not_found':
        res.status(404).json({
          error: 'contact_not_found',
          contactId: result.contactId,
        });
        return;
      case 'illegal_state':
        res.status(409).json({
          error: 'illegal_state',
          contactId: result.contactId,
          currentStatus: result.currentStatus,
        });
        return;
      case 'draft_failed':
        res.status(422).json({
          error: 'draft_failed',
          contactId: result.contactId,
          reason: result.reason,
        });
        return;
      default: {
        const _exhaustive: never = result;
        void _exhaustive;
        logger.error({ result }, 'unhandled DraftAnywayResult status');
        res.status(500).json({ error: 'internal_error' });
        return;
      }
    }
  } catch (err) {
    next(err);
  }
});
