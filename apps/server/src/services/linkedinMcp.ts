/**
 * LinkedIn MCP client wrapper (D11, tasks.md § 8.2).
 *
 * The Node server embeds an MCP *client* that spawns the local
 * `linkedin-mcp-server` checkout over stdio:
 *
 *   uv run --directory <config.LINKEDIN_MCP_DIR> -m linkedin_mcp_server
 *
 * That server drives a dedicated real-browser Chrome session logged into the
 * owner's LinkedIn account. This module is the ONLY place the rest of the
 * codebase talks to it. Responsibilities:
 *
 *   - Process lifecycle: lazy start on first call, restart with exponential
 *     backoff after a crash, clean shutdown on server exit.
 *   - Typed wrappers for the eight tools we use, Zod-validated at the
 *     boundary (coding-standards: "if TypeScript thinks it's a string, it's
 *     a string").
 *   - Error taxonomy: every tool outcome maps to one of
 *     `ok | already_done | skipped_permanent | retriable | outcome_unknown |
 *     checkpoint` so the scheduler (§ 8.3) can decide retry / skip / trip the
 *     circuit breaker without knowing provider details.
 *
 * D11 invariants enforced here:
 *   - `outcome_unknown` is NEVER retried blindly — callers must re-read state
 *     first. The classification functions surface it as its own class.
 *   - `checkpoint` (captcha / login challenge / verification wall) is the
 *     circuit-breaker trigger.
 */

import { z } from 'zod';
import { config } from '../config/index.js';
import { logger } from '../logger.js';

// ─── result schemas (Zod at the I/O boundary) ───────────────────────────────

/** Result of `connect_with_person`. Statuses per the server's docstring. */
export const ConnectResultSchema = z
  .object({
    status: z.string(),
    url: z.string().optional(),
    message: z.string().optional(),
    note_sent: z.boolean().optional(),
    retry_safe: z.boolean().optional(),
  })
  .passthrough();
export type ConnectResult = z.infer<typeof ConnectResultSchema>;

/**
 * Result of `send_message` / `reply_to_conversation`. Field types verified
 * against the server's `contracts.message_action_result` (8.9 drill finding
 * #4: `recipient_selected` is a BOOLEAN; the original string type made Zod
 * reject a REAL send result, misclassifying a completed send as retriable —
 * a double-send hazard). Only the fields we actually read are validated;
 * everything else passes through untyped so a server-side field change can
 * never again invalidate a result we don't even use.
 */
export const MessageResultSchema = z
  .object({
    status: z.string().optional(),
    sent: z.boolean().optional(),
    retry_safe: z.boolean().optional(),
    thread_id: z.string().nullable().optional(),
    url: z.string().optional(),
    message: z.string().optional(),
  })
  .passthrough();
export type MessageResult = z.infer<typeof MessageResultSchema>;

/**
 * Result of `get_inbox` / `get_conversation`. The server returns RAW TEXT
 * sections (it's built for LLM consumption), plus optional references
 * (e.g. thread ids discovered by click-visiting rows). Parsing the raw text
 * into messages is the poller's job (§ 8.5), with fixtures.
 */
export const TextSectionsResultSchema = z
  .object({
    url: z.string().optional(),
    sections: z.record(z.string()).optional(),
    references: z.unknown().optional(),
    section_errors: z.record(z.string()).optional(),
  })
  .passthrough();
export type TextSectionsResult = z.infer<typeof TextSectionsResultSchema>;

/** Profile / search results — shape varies; keep loose, callers narrow. */
export const LooseObjectSchema = z.object({}).passthrough();
export type LooseObject = z.infer<typeof LooseObjectSchema>;

/**
 * Result of `get_sent_invitations` (our local MCP extension). Ground-truth
 * ledger of pending outgoing invitations. `status` is the fail-closed
 * contract: "unrecognized_page" means the read failed — callers must treat
 * it as an error, NEVER as an empty ledger (a scrape failure misread as
 * "nothing pending" would mark every pending contact as changed).
 */
export const SentInvitationsResultSchema = z
  .object({
    url: z.string().optional(),
    status: z.enum(['ok', 'empty', 'unrecognized_page']),
    invitations: z.array(
      z
        .object({
          name: z.string().nullable(),
          profile_path: z.string().nullable(),
          withdraw_label: z.string().nullable().optional(),
        })
        .passthrough(),
    ),
    withdraw_control_count: z.number().optional(),
    /** LinkedIn's own "People N" count on the page; null when absent. The
     *  reconciler compares it with invitations.length — absence inference
     *  is only safe when the parsed list is complete. */
    advertised_count: z.number().nullable().optional(),
    page_text_head: z.string().optional(),
  })
  .passthrough();
export type SentInvitationsResult = z.infer<typeof SentInvitationsResultSchema>;

// ─── error taxonomy ──────────────────────────────────────────────────────────

/**
 * Normalized outcome class for every automation action (tasks.md § 8.2):
 *   - ok                — action performed and verified by read-back
 *   - already_done      — world already in the target state (idempotent hit)
 *   - skipped_permanent — this contact/thread can't take the action, ever
 *                         (e.g. follow-only profile); skip with reason
 *   - retriable         — transient failure; safe to retry later
 *   - outcome_unknown   — transport died mid-action; NOT retry-safe; caller
 *                         must re-read state before any retry (D11)
 *   - checkpoint        — captcha / login challenge / verification wall /
 *                         explicit send failure; trips the circuit breaker
 */
export type OutcomeClass =
  | 'ok'
  | 'already_done'
  | 'skipped_permanent'
  | 'retriable'
  | 'outcome_unknown'
  | 'checkpoint';

export interface ClassifiedOutcome {
  readonly outcome: OutcomeClass;
  readonly reason: string;
}

/** Thrown when a tool call reports an error (`isError` content). */
export class LinkedInMcpToolError extends Error {
  constructor(
    readonly toolName: string,
    message: string,
  ) {
    super(`${toolName}: ${message}`);
    this.name = 'LinkedInMcpToolError';
  }
}

/** Thrown when the MCP process is down and backoff forbids reconnecting yet. */
export class LinkedInMcpUnavailableError extends Error {
  constructor(readonly retryAtMs: number) {
    super(
      `linkedin-mcp-server unavailable; next connection attempt allowed at ${new Date(retryAtMs).toISOString()}`,
    );
    this.name = 'LinkedInMcpUnavailableError';
  }
}

const CHECKPOINT_PATTERNS: readonly RegExp[] = [
  /captcha/i,
  /checkpoint/i,
  /challenge/i,
  /verif(y|ication)/i,
  /sign[ -]?in|log[ -]?in|logged out|session.*(expired|invalid)/i,
  /authenticat/i,
  /security check/i,
];

/**
 * Classify an error thrown by a tool call. Checkpoint-looking messages trip
 * the breaker; everything else is a transient failure worth retrying later.
 */
export function classifyToolError(err: unknown): ClassifiedOutcome {
  const text = err instanceof Error ? err.message : String(err);
  for (const pattern of CHECKPOINT_PATTERNS) {
    if (pattern.test(text)) {
      return { outcome: 'checkpoint', reason: text };
    }
  }
  return { outcome: 'retriable', reason: text };
}

/**
 * Map a `connect_with_person` result to the outcome taxonomy.
 *
 * Status meanings (from the server's docstring):
 *   - `connected`  — THIS call submitted the invitation (success)
 *   - `pending`    — an invitation was ALREADY outstanding before the call
 *   - `already_connected` / `accepted` — already 1st-degree (or the call
 *     accepted their incoming invite) — the acceptance path should fire
 *   - `follow_only` / `connect_unavailable` / `unavailable` /
 *     `note_not_supported` / `custom_note_limit_reached` — permanent for
 *     this profile
 *   - `send_failed` — LinkedIn refused; breaker-worthy
 *   - `outcome_unknown` — transport died; retry_safe=false
 */
export function classifyConnectResult(result: ConnectResult): ClassifiedOutcome {
  const reason = result.message ?? result.status;
  switch (result.status) {
    case 'connected':
      return { outcome: 'ok', reason };
    case 'pending':
      return { outcome: 'already_done', reason: 'invitation already pending' };
    case 'already_connected':
    case 'accepted':
      return { outcome: 'already_done', reason: 'already connected' };
    case 'follow_only':
    case 'connect_unavailable':
    case 'unavailable':
    case 'note_not_supported':
    case 'custom_note_limit_reached':
      return { outcome: 'skipped_permanent', reason };
    case 'send_failed':
      return { outcome: 'checkpoint', reason };
    case 'outcome_unknown':
      return { outcome: 'outcome_unknown', reason };
    default:
      return { outcome: 'retriable', reason: `unrecognized status: ${result.status}` };
  }
}

/**
 * Map a `send_message` / `reply_to_conversation` result to the taxonomy.
 *
 * `sent: true` is the only success signal (verified by the server via DOM
 * read-back). `enter_to_send_enabled` needs a one-time manual LinkedIn
 * setting change by the user — breaker-worthy with a human-readable reason.
 * `composer_occupied` means a human draft sits in that composer — retriable
 * later rather than destroying it. `composer_unavailable` is permanent for
 * the thread (quick-reply-only InMail).
 */
export function classifyMessageResult(result: MessageResult): ClassifiedOutcome {
  const reason = result.message ?? result.status ?? 'no status';
  if (result.sent === true) {
    return { outcome: 'ok', reason };
  }
  switch (result.status) {
    case 'outcome_unknown':
      return { outcome: 'outcome_unknown', reason };
    case 'enter_to_send_enabled':
      return {
        outcome: 'checkpoint',
        reason:
          'LinkedIn "Press Enter to Send" preference hides the Send button — switch it to "Click Send to send", then resume automation. ' +
          reason,
      };
    case 'composer_occupied':
      return { outcome: 'retriable', reason: 'a draft is already in the composer' };
    case 'composer_unavailable':
      return { outcome: 'skipped_permanent', reason };
    case 'send_failed':
      return { outcome: 'checkpoint', reason };
    default:
      return { outcome: 'retriable', reason };
  }
}

// ─── transport abstraction (injectable for tests) ───────────────────────────

/** Minimal connection surface the wrapper needs; production = MCP SDK. */
export interface McpConnection {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

export type McpConnectionFactory = () => Promise<McpConnection>;

/** Shape of an MCP CallTool result as the SDK returns it. */
const CallToolEnvelopeSchema = z
  .object({
    isError: z.boolean().optional(),
    structuredContent: z.unknown().optional(),
    content: z
      .array(
        z
          .object({ type: z.string(), text: z.string().optional() })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

/**
 * Unwrap a CallTool envelope into the tool's own result object. FastMCP
 * (Python) puts dict returns into `structuredContent`; older paths serialize
 * JSON into the first text content block. `isError` envelopes throw
 * `LinkedInMcpToolError` with the error text.
 */
export function unwrapToolResult(toolName: string, raw: unknown): unknown {
  const envelope = CallToolEnvelopeSchema.parse(raw);
  const firstText = envelope.content?.find(
    (c) => c.type === 'text' && typeof c.text === 'string',
  )?.text;

  if (envelope.isError === true) {
    throw new LinkedInMcpToolError(toolName, firstText ?? 'unknown tool error');
  }
  if (envelope.structuredContent !== undefined && envelope.structuredContent !== null) {
    return envelope.structuredContent;
  }
  if (firstText !== undefined) {
    try {
      return JSON.parse(firstText) as unknown;
    } catch {
      // Not JSON — give callers the raw text under a stable key.
      return { raw: firstText };
    }
  }
  return {};
}

/**
 * Production connection factory: spawns the Python server via uv over stdio.
 * Import of the SDK is done lazily inside the factory so unit tests (which
 * inject fakes) never load it.
 */
/**
 * Kill stale linkedin_mcp_server processes before spawning a fresh one.
 *
 * Live incident (Dec 17): orphaned MCP children from force-killed Hired
 * servers kept OWNERSHIP of the shared browser profile; every new spawn
 * lost the ownership check and exited instantly ("MCP error -32000:
 * Connection closed"), and the scheduler retried into the void for three
 * days. A single Hired server runs per machine (port guard), so any
 * pre-existing linkedin_mcp_server process at spawn time is either our
 * own crashed child or an orphan — killing it is always correct.
 * Best-effort and Windows-only (this deployment); failures are logged,
 * never fatal.
 */
async function sweepStaleMcpProcesses(): Promise<void> {
  if (process.platform !== 'win32') return;
  const { execFile } = await import('node:child_process');
  await new Promise<void>((resolve) => {
    execFile(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'linkedin_mcp_server' -and ($_.Name -eq 'python.exe' -or $_.Name -eq 'uv.exe') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
      ],
      { timeout: 15_000 },
      (err) => {
        if (err) {
          logger.warn({ err }, 'linkedin-mcp: stale-process sweep failed (non-fatal)');
        }
        resolve();
      },
    );
  });
}

export function createStdioConnectionFactory(mcpDir: string): McpConnectionFactory {
  return async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import(
      '@modelcontextprotocol/sdk/client/stdio.js'
    );

    await sweepStaleMcpProcesses();

    const transport = new StdioClientTransport({
      command: 'uv',
      // --no-auto-import (batch feedback #5, Dec 2026): by default the MCP
      // server IMPORTS the LinkedIn session from the user's own signed-in
      // Chrome on first auth. Two browser fingerprints sharing one cookie
      // made LinkedIn invalidate sessions repeatedly — login walls in BOTH
      // browsers, breaker trips all day. The automation must only ever use
      // its own dedicated session (created once via `uv run --directory
      // <dir> -m linkedin_mcp_server --login`), never cannibalize Chrome's.
      args: [
        'run',
        '--directory',
        mcpDir,
        '-m',
        'linkedin_mcp_server',
        '--no-auto-import',
        // INFO so connect-flow decisions (action signals, More-menu rereads)
        // land in the trace run's server.log for post-mortems.
        '--log-level',
        'info',
      ],
      // Inherit env (uv + Chrome need PATH, APPDATA etc. on Windows).
    });
    const client = new Client({ name: 'hired-server', version: '1.0.0' });
    await client.connect(transport);
    logger.info({ mcpDir }, 'linkedin-mcp-server connected (stdio)');

    return {
      callTool: async (name, args) =>
        client.callTool(
          { name, arguments: args },
          undefined,
          // Browser automation is slow; progress notifications reset the clock.
          { timeout: 240_000, resetTimeoutOnProgress: true },
        ),
      close: async () => {
        await client.close();
      },
    };
  };
}

// ─── the client wrapper ──────────────────────────────────────────────────────

const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 10 * 60_000;

export interface LinkedInMcpOptions {
  readonly connectionFactory: McpConnectionFactory;
  /** Injectable clock for tests. */
  readonly now?: () => number;
}

/**
 * Lazy, self-healing client for the LinkedIn MCP server.
 *
 * One instance per process (see `getLinkedInMcp()`); the scheduler is
 * single-flight so no internal locking is needed beyond the connect latch.
 */
export class LinkedInMcp {
  private connection: McpConnection | null = null;
  private connecting: Promise<McpConnection> | null = null;
  private consecutiveFailures = 0;
  private nextAttemptAtMs = 0;
  /** Serialization queue — see `call()`. */
  private pending: Promise<unknown> = Promise.resolve();
  private readonly factory: McpConnectionFactory;
  private readonly now: () => number;

  constructor(options: LinkedInMcpOptions) {
    this.factory = options.connectionFactory;
    this.now = options.now ?? Date.now;
  }

  /** Connect if needed, respecting crash backoff. */
  private async ensureConnected(): Promise<McpConnection> {
    if (this.connection) return this.connection;
    if (this.connecting) return this.connecting;

    const nowMs = this.now();
    if (nowMs < this.nextAttemptAtMs) {
      throw new LinkedInMcpUnavailableError(this.nextAttemptAtMs);
    }

    this.connecting = this.factory().then(
      (conn) => {
        this.connection = conn;
        this.connecting = null;
        this.consecutiveFailures = 0;
        return conn;
      },
      (err: unknown) => {
        this.connecting = null;
        this.consecutiveFailures += 1;
        const delay = Math.min(
          BACKOFF_BASE_MS * 2 ** (this.consecutiveFailures - 1),
          BACKOFF_MAX_MS,
        );
        this.nextAttemptAtMs = this.now() + delay;
        logger.warn(
          { err, consecutiveFailures: this.consecutiveFailures, retryInMs: delay },
          'linkedin-mcp-server connection failed',
        );
        throw err;
      },
    );
    return this.connecting;
  }

  /** Drop a dead connection so the next call reconnects (with backoff). */
  private handleTransportFailure(): void {
    this.connection = null;
    this.consecutiveFailures += 1;
    const delay = Math.min(
      BACKOFF_BASE_MS * 2 ** (this.consecutiveFailures - 1),
      BACKOFF_MAX_MS,
    );
    this.nextAttemptAtMs = this.now() + delay;
  }

  /**
   * All tool calls are SERIALIZED through a promise chain: the server drives
   * ONE real Chrome session, and two concurrent tool calls would interleave
   * page navigations. The scheduler (§ 8.3) and the detection poller (§ 8.5)
   * both go through this client, so the mutual exclusion lives here rather
   * than being each caller's problem.
   */
  private call(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    const run = async (): Promise<unknown> => {
      const conn = await this.ensureConnected();
      try {
        const raw = await conn.callTool(toolName, args);
        return unwrapToolResult(toolName, raw);
      } catch (err) {
        if (!(err instanceof LinkedInMcpToolError)) {
          // Transport-level failure (process died, pipe broke): reset so the
          // next call restarts the server. Tool-level errors keep the session.
          this.handleTransportFailure();
        }
        throw err;
      }
    };
    // Chain regardless of the previous call's fate; park a catch on the
    // stored tail so an unhandled-rejection warning never fires for it.
    const result = this.pending.then(run, run);
    this.pending = result.catch(() => undefined);
    return result;
  }

  // ── typed tool wrappers ──

  /** Send a bare connection request (Flow B: no note unless explicitly given). */
  async connectWithPerson(linkedinUsername: string, note?: string): Promise<ConnectResult> {
    const args: Record<string, unknown> = { linkedin_username: linkedinUsername };
    if (note !== undefined) args['note'] = note;
    return ConnectResultSchema.parse(await this.call('connect_with_person', args));
  }

  /** Compose + send a NEW message from the recipient's profile (not a thread reply). */
  async sendMessage(linkedinUsername: string, message: string): Promise<MessageResult> {
    return MessageResultSchema.parse(
      await this.call('send_message', {
        linkedin_username: linkedinUsername,
        message,
        confirm_send: true,
      }),
    );
  }

  /** Reply inside an existing thread (the safe path for follow-ups + InMails). */
  async replyToConversation(threadId: string, message: string): Promise<MessageResult> {
    return MessageResultSchema.parse(
      await this.call('reply_to_conversation', {
        thread_id: threadId,
        message,
        confirm_send: true,
      }),
    );
  }

  /** Send a local file as its own message in a thread (our local MCP
   *  extension — the resume follow-on after an approved DM). */
  async sendAttachmentToConversation(
    threadId: string,
    filePath: string,
  ): Promise<MessageResult> {
    return MessageResultSchema.parse(
      await this.call('send_attachment_to_conversation', {
        thread_id: threadId,
        file_path: filePath,
        confirm_send: true,
      }),
    );
  }

  /** Read a profile (acceptance detection: connection degree / Connect state).
   *  Pass `sections` (e.g. 'experience') for detail pages — used by employer
   *  verification to read the contact's CURRENT employer from LinkedIn
   *  itself rather than trusting discovery's web-search claim. */
  async getPersonProfile(
    linkedinUsername: string,
    sections?: string,
  ): Promise<LooseObject> {
    return LooseObjectSchema.parse(
      await this.call('get_person_profile', {
        linkedin_username: linkedinUsername,
        ...(sections ? { sections } : {}),
      }),
    );
  }

  /** Read LinkedIn's Sent-invitations ledger (reconciliation ground truth —
   *  our local MCP extension). One or two page loads cover EVERY pending
   *  outgoing invitation, however many contacts are in flight. */
  async getSentInvitations(): Promise<SentInvitationsResult> {
    return SentInvitationsResultSchema.parse(
      await this.call('get_sent_invitations', {}),
    );
  }

  /** Read the authenticated account's own profile (display-name resolution). */
  async getMyProfile(): Promise<LooseObject> {
    return LooseObjectSchema.parse(await this.call('get_my_profile', {}));
  }

  /** List recent inbox conversations (raw text sections + references). */
  async getInbox(limit = 20): Promise<TextSectionsResult> {
    return TextSectionsResultSchema.parse(await this.call('get_inbox', { limit }));
  }

  /** Read one conversation by participant username or thread id. */
  async getConversation(
    selector: { linkedinUsername: string } | { threadId: string },
  ): Promise<TextSectionsResult> {
    const args: Record<string, unknown> =
      'threadId' in selector
        ? { thread_id: selector.threadId }
        : { linkedin_username: selector.linkedinUsername };
    return TextSectionsResultSchema.parse(await this.call('get_conversation', args));
  }

  /** People search (future discovery adapter; registered for completeness). */
  async searchPeople(args: Record<string, unknown>): Promise<LooseObject> {
    return LooseObjectSchema.parse(await this.call('search_people', args));
  }

  /** Company employee listing (future discovery adapter). */
  async getCompanyEmployees(args: Record<string, unknown>): Promise<LooseObject> {
    return LooseObjectSchema.parse(await this.call('get_company_employees', args));
  }

  /** Shut down the spawned server process. Call on server exit. */
  async close(): Promise<void> {
    if (this.connection) {
      const conn = this.connection;
      this.connection = null;
      await conn.close().catch((err: unknown) => {
        logger.warn({ err }, 'linkedin-mcp-server close failed');
      });
    }
  }
}

// ─── process-wide singleton ──────────────────────────────────────────────────

let singleton: LinkedInMcp | null = null;

/**
 * Get the process-wide client, or `null` when `LINKEDIN_MCP_DIR` isn't
 * configured (automation features must no-op in that case — tasks.md § 8.1).
 */
export function getLinkedInMcp(): LinkedInMcp | null {
  if (config.LINKEDIN_MCP_DIR === undefined) return null;
  if (!singleton) {
    singleton = new LinkedInMcp({
      connectionFactory: createStdioConnectionFactory(config.LINKEDIN_MCP_DIR),
    });
  }
  return singleton;
}
