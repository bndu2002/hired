/**
 * Dev-only routes for live-validating slices before pushing.
 *
 * Behind the shared-secret gate like any other /api/* route. Used while
 * standing up a slice end-to-end against a real DB and real Gmail account.
 * Should be feature-flagged or removed before shipping to prod — same
 * footing as /api/discovery-test from the discovery-llm-rd slice.
 *
 *   GET  /api/dev/gmail-messages?accountId=N&q=&limit=
 *     List recent Gmail messages for an account, with optional query (defaults
 *     to `from:linkedin.com`). Lets Vandana see what IDs exist in the inbox
 *     without hunting through Gmail's web UI.
 *
 *   POST /api/dev/process-message
 *     Body: { accountId: number, messageId: string }
 *     Run one message through the exact same pipeline the inbound poller uses,
 *     bypassing the history watermark. Returns the parser result, matched
 *     contact (or skip reason), and status transition that happened.
 *
 * Side-effect warning: `process-message` MUTATES state the same way the poll
 * does. If you replay an old "accepted" email against a contact that's already
 * CONNECTED, the state-machine guards make it a no-op; still, don't run this
 * against production data expecting read-only behavior.
 */

import { type Router as RouterType, Router } from 'express';
import { z } from 'zod';
import { makeEvent } from '../core/events.js';
import * as contactRepo from '../db/repositories/contact.repo.js';
import * as eventRepo from '../db/repositories/event.repo.js';
import * as jobRepo from '../db/repositories/job.repo.js';
import * as runRepo from '../db/repositories/run.repo.js';
import { logger } from '../logger.js';
import { buildGmailClient } from '../services/gmail.js';
import { processMessage } from '../services/gmailInboundPoller.js';
import { automationScheduler } from '../services/linkedinAutomation.js';
import { linkedinMcpPoller } from '../services/linkedinMcpPoller.js';

export const devRouter: RouterType = Router();

// ─── D11 live-drill helpers (tasks.md § 8.9) ────────────────────────────────
//
// The automation loop is deliberately slow (3–12 min jitter between actions,
// 30–60 min between poll cycles). A live drill can't wait for that, so these
// endpoints run EXACTLY one scheduler tick / one poll cycle on demand — the
// same code paths, every guardrail still enforced (a tick outside the send
// window returns `outside_window` instead of acting; that refusal is itself
// one of the drill's assertions). Dev-only, like everything in this router.

/**
 * POST /api/dev/automation/tick — run one scheduler decision now.
 * Returns the TickResult: what ran (or why nothing did).
 */
devRouter.post('/automation/tick', async (_req, res, next) => {
  try {
    // tryRunOnce shares the scheduler's single-flight guard — a manual tick
    // can never race the timer loop into duplicate actions (8.9 finding).
    const result = await automationScheduler.tryRunOnce();
    if (result === null) {
      res.status(409).json({ error: 'tick_in_flight' });
      return;
    }
    logger.info({ result }, 'dev: manual automation tick');
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/dev/automation/poll — run one detection poll cycle now
 * (acceptance checks, thread-id resolution, reply reads, follow-up drafts).
 */
devRouter.post('/automation/poll', async (_req, res, next) => {
  try {
    // Shares the poller's single-flight guard (8.9 finding #3: concurrent
    // cycles interleave budgets and mis-report each other's findings).
    const result = await linkedinMcpPoller.tryRunPollCycle();
    if (result === null) {
      res.status(409).json({ error: 'poll_cycle_in_flight' });
      return;
    }
    logger.info({ result }, 'dev: manual poll cycle');
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/dev/mcp/profile?username=<slug> — raw profile read through the
 * live MCP session. Drill observability: shows exactly what text the degree
 * parser sees, so fixture drift gets caught with evidence, not guesses.
 */
devRouter.get('/mcp/profile', async (req, res, next) => {
  try {
    const username = z.string().min(1).safeParse(req.query['username']);
    if (!username.success) {
      res.status(400).json({ error: 'username query param required' });
      return;
    }
    const { getLinkedInMcp } = await import('../services/linkedinMcp.js');
    const { getSection, parseProfileDegree } = await import(
      '../core/linkedinMcpParsers.js'
    );
    const mcp = getLinkedInMcp();
    if (!mcp) {
      res.status(409).json({ error: 'mcp_not_configured' });
      return;
    }
    const sections =
      typeof req.query['sections'] === 'string' && req.query['sections']
        ? req.query['sections']
        : undefined;
    const profile = await mcp.getPersonProfile(username.data, sections);
    const text = getSection(profile, 'main_profile');
    const sectionHeads: Record<string, string[]> = {};
    const all = (profile as { sections?: Record<string, string> }).sections ?? {};
    for (const [name, body] of Object.entries(all)) {
      if (name !== 'main_profile' && typeof body === 'string') {
        sectionHeads[name] = body.split('\n').slice(0, 60);
      }
    }
    res.json({
      degreeParsed: text ? parseProfileDegree(text) : null,
      mainProfileHead: text ? text.split('\n').slice(0, 40) : null,
      sectionNames: Object.keys(all),
      sectionHeads,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/dev/mcp/sent-invitations — raw read of LinkedIn's Sent-invitations
 * ledger through the live MCP session. Reconciliation observability: shows
 * exactly which names/slugs the reconciler would diff against CONNECT_SENT,
 * plus the fail-closed status and page diagnostics.
 */
devRouter.get('/mcp/sent-invitations', async (_req, res, next) => {
  try {
    const { getLinkedInMcp } = await import('../services/linkedinMcp.js');
    const mcp = getLinkedInMcp();
    if (!mcp) {
      res.status(409).json({ error: 'mcp_not_configured' });
      return;
    }
    const result = await mcp.getSentInvitations();
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/dev/mcp/conversation?username=<slug> — raw conversation text
 * through the live MCP session. Drill observability: lets us verify
 * Chrome-side truth (did a send actually land in the thread?) before any
 * retry decision. Side effect: resolving by username click-visits matching
 * inbox rows, which can mark the thread read.
 */
devRouter.get('/mcp/conversation', async (req, res, next) => {
  try {
    const username = z.string().min(1).safeParse(req.query['username']);
    if (!username.success) {
      res.status(400).json({ error: 'username query param required' });
      return;
    }
    const { getLinkedInMcp } = await import('../services/linkedinMcp.js');
    const { getSection } = await import('../core/linkedinMcpParsers.js');
    const mcp = getLinkedInMcp();
    if (!mcp) {
      res.status(409).json({ error: 'mcp_not_configured' });
      return;
    }
    const conv = await mcp.getConversation({ linkedinUsername: username.data });
    const text = getSection(conv, 'conversation');
    res.json({
      url: (conv as { url?: string }).url ?? null,
      conversationLines: text ? text.split('\n') : null,
      references: (conv as { references?: unknown }).references ?? null,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/dev/mcp/attach { threadId, filePath } — fire the local
 * send_attachment_to_conversation tool directly (resume-attachment drill:
 * validate the upload mechanics against a known safe thread before any
 * real recruiter sees them).
 */
const attachProbeSchema = z.object({
  threadId: z.string().min(1),
  filePath: z.string().min(1),
});

devRouter.post('/mcp/attach', async (req, res, next) => {
  try {
    const parsed = attachProbeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: 'invalid_payload', details: parsed.error.flatten() });
      return;
    }
    const { getLinkedInMcp } = await import('../services/linkedinMcp.js');
    const mcp = getLinkedInMcp();
    if (!mcp) {
      res.status(409).json({ error: 'mcp_not_configured' });
      return;
    }
    const result = await mcp.sendAttachmentToConversation(
      parsed.data.threadId,
      parsed.data.filePath,
    );
    logger.info({ result }, 'dev: attachment probe result');
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/dev/mcp/reply { threadId, message } — send an operator-approved
 * text into an existing conversation. Approval-gate note: this probe is only
 * ever called with text the user approved verbatim in chat (e.g. the Dec 19
 * Sathya apology); it is not wired to any automation.
 */
const replyProbeSchema = z.object({
  threadId: z.string().min(1),
  message: z.string().min(1).max(8000),
});

devRouter.post('/mcp/reply', async (req, res, next) => {
  try {
    const parsed = replyProbeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: 'invalid_payload', details: parsed.error.flatten() });
      return;
    }
    const { getLinkedInMcp } = await import('../services/linkedinMcp.js');
    const mcp = getLinkedInMcp();
    if (!mcp) {
      res.status(409).json({ error: 'mcp_not_configured' });
      return;
    }
    const result = await mcp.replyToConversation(
      parsed.data.threadId,
      parsed.data.message,
    );
    logger.info({ result }, 'dev: reply probe result');
    res.json(result);
  } catch (err) {
    next(err);
  }
});

const drillSeedSchema = z.object({
  /** The alt account's profile URL — the drill's target. */
  linkedinUrl: z.string().url(),
  name: z.string().min(1).max(200),
  title: z.string().max(200).optional(),
  companyName: z.string().max(200).default('Drill Co'),
  jobTitle: z.string().max(200).default('Live Drill Role (8.9)'),
});

/**
 * POST /api/dev/drill/seed — create the drill fixture: a DRILL job + run +
 * one contact already in CONNECT_DRAFTED (as if the Run modal's Send had
 * selected them), pointed at the alt account. From there the real pipeline
 * takes over: tick → connect sends → accept from the alt account → poll →
 * DM drafts → approve in the dashboard → tick → DM sends → reply → poll.
 *
 * Idempotent-ish: the job upserts by its synthetic URL; each call creates a
 * fresh run + contact (handy for re-drilling — the old contact keeps its
 * event history).
 */
devRouter.post('/drill/seed', async (req, res, next) => {
  try {
    const parsed = drillSeedSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: 'invalid_payload', details: parsed.error.flatten() });
      return;
    }
    const input = parsed.data;

    const { job } = await jobRepo.upsertByUrl({
      source: 'paste_link',
      companyName: input.companyName,
      jobTitle: input.jobTitle,
      jobUrl: 'https://drill.local/phase-8-9-live-drill',
      jobDescription: 'Synthetic job for the D11 live drill (tasks.md § 8.9).',
    });
    const run = await runRepo.createRun({ jobId: job.id, channels: 'linkedin' });
    const [contact] = await contactRepo.createMany(run.id, [
      {
        name: input.name,
        ...(input.title !== undefined ? { title: input.title } : {}),
        linkedinUrl: input.linkedinUrl,
        discoveredVia: 'drill_seed',
      },
    ]);
    if (!contact) throw new Error('drill seed: contact insert returned no row');

    // Same event trail the orchestrator writes at Run-modal Send: the
    // selection IS the bulk approval for a bare connect (D11).
    await eventRepo.append(
      contact.id,
      makeEvent('contact_discovered', { discoveredVia: 'drill_seed' }),
    );
    await eventRepo.append(
      contact.id,
      makeEvent('contact_selected', { gmail: false, linkedin: true }),
    );
    await eventRepo.append(contact.id, makeEvent('linkedin_connect_drafted', {}));
    await contactRepo.updateSelection(contact.id, { gmail: false, linkedin: true });
    await contactRepo.updateLinkedinStatus(contact.id, 'CONNECT_DRAFTED');
    await runRepo.updateStatus(run.id, 'COMPLETED');

    logger.info(
      { jobId: job.id, runId: run.id, contactId: contact.id },
      'dev: drill fixture seeded',
    );
    res.status(201).json({
      jobId: job.id,
      runId: run.id,
      contactId: contact.id,
      linkedinStatus: 'CONNECT_DRAFTED',
      next: 'POST /api/dev/automation/tick (with automation enabled) to send the connect',
    });
  } catch (err) {
    next(err);
  }
});

// ─── list recent messages ───────────────────────────────────────────────────

const listQuerySchema = z.object({
  accountId: z.coerce.number().int().positive(),
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

devRouter.get('/gmail-messages', async (req, res, next) => {
  try {
    const parsed = listQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: 'invalid_query', details: parsed.error.flatten() });
      return;
    }
    const { accountId, q, limit } = parsed.data;

    const { account, gmail } = await buildGmailClient(accountId);
    const listRes = await gmail.users.messages.list({
      userId: 'me',
      q: q ?? 'from:linkedin.com',
      maxResults: limit ?? 20,
    });

    const stubs = listRes.data.messages ?? [];
    // Enrich each stub with From/Subject/Date so the user can pick without a
    // second round-trip. Serial fetches — small list and this is dev.
    const enriched = [];
    for (const stub of stubs) {
      if (!stub.id) continue;
      const msg = await gmail.users.messages.get({
        userId: 'me',
        id: stub.id,
        format: 'metadata',
        metadataHeaders: ['From', 'Subject', 'Date'],
      });
      const headers = msg.data.payload?.headers ?? [];
      const h = (name: string): string =>
        headers.find((x) => x.name?.toLowerCase() === name.toLowerCase())
          ?.value ?? '';
      enriched.push({
        id: stub.id,
        threadId: msg.data.threadId ?? null,
        from: h('From'),
        subject: h('Subject'),
        date: h('Date'),
        snippet: msg.data.snippet ?? '',
      });
    }

    res.json({
      account: {
        id: account.id,
        email: account.email,
        role: account.role,
      },
      query: q ?? 'from:linkedin.com',
      count: enriched.length,
      messages: enriched,
    });
  } catch (err) {
    next(err);
  }
});

// ─── process one message through the pipeline ───────────────────────────────

const processBodySchema = z.object({
  accountId: z.number().int().positive(),
  messageId: z.string().min(1).max(128),
});

devRouter.post('/process-message', async (req, res, next) => {
  try {
    const parsed = processBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: 'invalid_payload', details: parsed.error.flatten() });
      return;
    }
    const { accountId, messageId } = parsed.data;

    const { account, gmail } = await buildGmailClient(accountId);
    logger.info(
      { accountId, messageId, email: account.email, role: account.role },
      'dev: replaying message through pipeline',
    );

    const result = await processMessage(gmail, messageId, account.role);

    // Dev-only: also fetch the full body and surface every linkedin.com URL
    // we can find, so we can see what shape LinkedIn's email templates
    // actually use when the parser's /in/<slug> regex comes up empty.
    const diagnostics = await collectUrlDiagnostics(gmail, messageId);

    logger.info(
      {
        accountId,
        messageId,
        outcome: result.outcome,
        matched: result.debug.matchedContactId,
        statusChange: result.debug.statusChange,
      },
      'dev: process-message complete',
    );

    res.json({
      account: {
        id: account.id,
        email: account.email,
        role: account.role,
      },
      messageId,
      ...result,
      diagnostics,
    });
  } catch (err) {
    next(err);
  }
});

// ─── diagnostic: see every linkedin.com URL the body contains ───────────────

/**
 * Pulls the full plaintext + html bodies and scans for every linkedin.com URL,
 * sorted into "profile-shaped" (what the parser accepts) and "other" (tracked
 * redirects, help pages, etc.). When the parser returns `parsed: null` on an
 * email we think should work, this tells us exactly what the body contains so
 * we can either expand the regex or decide a different extraction strategy.
 */
async function collectUrlDiagnostics(
  gmail: Awaited<ReturnType<typeof buildGmailClient>>['gmail'],
  messageId: string,
): Promise<{
  profileUrls: string[];
  otherLinkedinUrls: string[];
  textBodyLength: number;
  htmlBodyLength: number;
}> {
  const res = await gmail.users.messages.get({
    userId: 'me',
    id: messageId,
    format: 'full',
  });
  const bodies = extractAllBodies(res.data.payload);

  const combined = bodies.textBody + '\n' + bodies.htmlBody;
  // Loosest match: any https?://[subdomain.]linkedin.com/<something>
  const ALL = /https?:\/\/[a-z0-9.-]*linkedin\.com\/[^\s"'<>)]+/gi;
  const matches = combined.match(ALL) ?? [];

  // Dedupe, bucket by whether the path is /in/<slug>
  const seen = new Set<string>();
  const profileUrls: string[] = [];
  const otherLinkedinUrls: string[] = [];
  for (const raw of matches) {
    // Trim trailing punctuation / entity bits that caught on
    const clean = raw.replace(/[.,;:!?)\]'">]+$/, '');
    if (seen.has(clean)) continue;
    seen.add(clean);
    if (/\/in\/[A-Za-z0-9_%-]+/i.test(clean)) {
      profileUrls.push(clean);
    } else {
      otherLinkedinUrls.push(clean);
    }
  }

  return {
    profileUrls,
    otherLinkedinUrls: otherLinkedinUrls.slice(0, 20), // bound noise
    textBodyLength: bodies.textBody.length,
    htmlBodyLength: bodies.htmlBody.length,
  };
}

// Lightweight re-implementation of the body walker so we don't need to export
// extractBodies from the poller (keep its surface minimal).
function extractAllBodies(payload: unknown): {
  textBody: string;
  htmlBody: string;
} {
  let textBody = '';
  let htmlBody = '';
  function walk(part: unknown): void {
    if (!part || typeof part !== 'object') return;
    const p = part as {
      mimeType?: string;
      body?: { data?: string };
      parts?: unknown[];
    };
    const data = p.body?.data;
    if (data) {
      if (p.mimeType === 'text/plain' && !textBody) textBody = decode(data);
      else if (p.mimeType === 'text/html' && !htmlBody) htmlBody = decode(data);
    }
    for (const child of p.parts ?? []) walk(child);
  }
  walk(payload);
  return { textBody, htmlBody };
}

function decode(data: string): string {
  return Buffer.from(
    data.replace(/-/g, '+').replace(/_/g, '/'),
    'base64',
  ).toString('utf-8');
}
