/**
 * LinkedIn automation control routes (D11, tasks.md § 8.3).
 *
 *   GET  /api/linkedin-automation/status  → AutomationStatus (enabled,
 *          paused reason, send window, cap usage) — feeds the dashboard
 *          banner/chip.
 *   POST /api/linkedin-automation/pause   → { reason? } user-initiated pause
 *   POST /api/linkedin-automation/resume  → re-enable + clear paused reason
 *
 * Thin per coding-standards: validate → call the scheduler → shape response.
 * The scheduler owns all guardrail logic.
 */

import { type Router as RouterType, Router } from 'express';
import { z } from 'zod';
import { config } from '../config/index.js';
import * as settingRepo from '../db/repositories/setting.repo.js';
import { automationScheduler } from '../services/linkedinAutomation.js';
import { SETTING_KEYS } from '../services/settingsSeeder.js';

export const linkedinAutomationRouter: RouterType = Router();

const pauseBodySchema = z.object({
  reason: z.string().max(500).optional(),
});

// ─── GET /api/linkedin-automation/status ────────────────────────────────────

linkedinAutomationRouter.get('/status', async (_req, res, next) => {
  try {
    const status = await automationScheduler.getStatus();
    const resumePath = (
      await settingRepo.get(SETTING_KEYS.linkedinResumePath)
    )?.value.trim();
    res.json({
      ...status,
      // When the MCP dir isn't configured, the UI should hide the enable
      // toggle entirely — there is nothing to enable (tasks.md § 8.1).
      mcpConfigured: config.LINKEDIN_MCP_DIR !== undefined,
      // The Approvals card shows its "Attach resume" checkbox only when a
      // resume path is configured (resume feature, Dec 2026).
      resumeConfigured: Boolean(resumePath),
    });
  } catch (err) {
    next(err);
  }
});

// ─── POST /api/linkedin-automation/pause ────────────────────────────────────

linkedinAutomationRouter.post('/pause', async (req, res, next) => {
  try {
    const parsed = pauseBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: 'invalid_payload', details: parsed.error.flatten() });
      return;
    }
    await automationScheduler.pause(parsed.data.reason ?? 'paused by user');
    res.status(202).json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ─── POST /api/linkedin-automation/resume ───────────────────────────────────

linkedinAutomationRouter.post('/resume', async (_req, res, next) => {
  try {
    if (config.LINKEDIN_MCP_DIR === undefined) {
      res.status(409).json({
        error: 'mcp_not_configured',
        message:
          'LINKEDIN_MCP_DIR is not set — configure the linkedin-mcp-server checkout path in .env before enabling automation.',
      });
      return;
    }
    await automationScheduler.resume();
    res.status(202).json({ ok: true });
  } catch (err) {
    next(err);
  }
});
