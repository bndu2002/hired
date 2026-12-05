/**
 * Unit tests for the LinkedIn MCP client wrapper (tasks.md § 8.2).
 *
 * Everything runs against a fake `McpConnection` — no SDK, no process spawn.
 * Covers: envelope unwrapping, the outcome taxonomy mappings, lazy connect,
 * crash restart with backoff, and tool-vs-transport error handling.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  classifyConnectResult,
  classifyMessageResult,
  classifyToolError,
  LinkedInMcp,
  LinkedInMcpToolError,
  LinkedInMcpUnavailableError,
  MessageResultSchema,
  unwrapToolResult,
  type ConnectResult,
  type McpConnection,
  type MessageResult,
} from '../linkedinMcp.js';

// ─── helpers ─────────────────────────────────────────────────────────────────

function fakeConnection(
  callTool: McpConnection['callTool'],
): McpConnection & { closed: boolean } {
  const conn = {
    closed: false,
    callTool,
    close: async () => {
      conn.closed = true;
    },
  };
  return conn;
}

function structured(result: unknown): unknown {
  return { content: [], structuredContent: result };
}

// ─── unwrapToolResult ────────────────────────────────────────────────────────

describe('unwrapToolResult', () => {
  it('prefers structuredContent when present', () => {
    const out = unwrapToolResult('t', {
      content: [{ type: 'text', text: '{"status":"ignored"}' }],
      structuredContent: { status: 'connected' },
    });

    expect(out).toEqual({ status: 'connected' });
  });

  it('falls back to parsing the first text block as JSON', () => {
    const out = unwrapToolResult('t', {
      content: [{ type: 'text', text: '{"status":"pending"}' }],
    });

    expect(out).toEqual({ status: 'pending' });
  });

  it('wraps non-JSON text under a raw key', () => {
    const out = unwrapToolResult('t', {
      content: [{ type: 'text', text: 'plain text' }],
    });

    expect(out).toEqual({ raw: 'plain text' });
  });

  it('throws LinkedInMcpToolError on isError envelopes', () => {
    expect(() =>
      unwrapToolResult('connect_with_person', {
        isError: true,
        content: [{ type: 'text', text: 'session expired, please log in' }],
      }),
    ).toThrow(LinkedInMcpToolError);
  });
});

// ─── outcome taxonomy ────────────────────────────────────────────────────────

describe('classifyConnectResult', () => {
  const cases: readonly [string, string][] = [
    ['connected', 'ok'],
    ['pending', 'already_done'],
    ['already_connected', 'already_done'],
    ['accepted', 'already_done'],
    ['follow_only', 'skipped_permanent'],
    ['connect_unavailable', 'skipped_permanent'],
    ['unavailable', 'skipped_permanent'],
    ['note_not_supported', 'skipped_permanent'],
    ['custom_note_limit_reached', 'skipped_permanent'],
    ['send_failed', 'checkpoint'],
    ['outcome_unknown', 'outcome_unknown'],
    ['something_new', 'retriable'],
  ];

  it.each(cases)('maps %s → %s', (status, expected) => {
    const result: ConnectResult = { status };

    const { outcome } = classifyConnectResult(result);

    expect(outcome).toBe(expected);
  });
});

describe('classifyMessageResult', () => {
  it('maps sent:true → ok regardless of status', () => {
    const result: MessageResult = { sent: true, status: 'sent', thread_id: 'th_1' };

    expect(classifyMessageResult(result).outcome).toBe('ok');
  });

  const cases: readonly [string, string][] = [
    ['outcome_unknown', 'outcome_unknown'],
    ['enter_to_send_enabled', 'checkpoint'],
    ['composer_occupied', 'retriable'],
    ['composer_unavailable', 'skipped_permanent'],
    ['send_failed', 'checkpoint'],
    ['anything_else', 'retriable'],
  ];

  it.each(cases)('maps unsent %s → %s', (status, expected) => {
    const result: MessageResult = { sent: false, status };

    expect(classifyMessageResult(result).outcome).toBe(expected);
  });

  it('carries a human-actionable reason for enter_to_send_enabled', () => {
    const { reason } = classifyMessageResult({
      sent: false,
      status: 'enter_to_send_enabled',
    });

    expect(reason).toMatch(/Click Send to send/);
  });

  it('parses a REAL send_message result verbatim (8.9 drill regression)', () => {
    // The exact shape the server's contracts.message_action_result builds —
    // recipient_selected is a BOOLEAN. The original schema typed it as a
    // string, so Zod rejected a genuinely-successful send result and the
    // completed send was misclassified as retriable (double-send hazard,
    // caught live on contact 124).
    const realPayload = {
      url: 'https://www.linkedin.com/messaging/thread/2-abc==/',
      status: 'sent',
      message: 'Message sent and verified in the thread.',
      recipient_selected: true,
      sent: true,
      retry_safe: false,
      thread_id: '2-abc==',
    };

    const parsed = MessageResultSchema.parse(realPayload);

    expect(parsed.sent).toBe(true);
    expect(parsed.thread_id).toBe('2-abc==');
    expect(classifyMessageResult(parsed).outcome).toBe('ok');
  });
});

describe('classifyToolError', () => {
  it.each([
    'CAPTCHA required',
    'security checkpoint reached',
    'please verify your identity',
    'session expired — log in again',
    'authentication failed',
  ])('classifies "%s" as checkpoint', (message) => {
    expect(classifyToolError(new Error(message)).outcome).toBe('checkpoint');
  });

  it('classifies ordinary failures as retriable', () => {
    expect(classifyToolError(new Error('timeout waiting for page')).outcome).toBe(
      'retriable',
    );
  });
});

// ─── LinkedInMcp lifecycle ───────────────────────────────────────────────────

describe('LinkedInMcp', () => {
  it('lazily connects once and reuses the connection', async () => {
    const callTool = vi.fn().mockResolvedValue(structured({ status: 'connected' }));
    const factory = vi.fn().mockResolvedValue(fakeConnection(callTool));
    const client = new LinkedInMcp({ connectionFactory: factory });

    await client.connectWithPerson('someone');
    await client.getInbox(5);

    expect(factory).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenNthCalledWith(1, 'connect_with_person', {
      linkedin_username: 'someone',
    });
    expect(callTool).toHaveBeenNthCalledWith(2, 'get_inbox', { limit: 5 });
  });

  it('omits the note argument unless given (Flow B: bare connects)', async () => {
    const callTool = vi.fn().mockResolvedValue(structured({ status: 'connected' }));
    const client = new LinkedInMcp({
      connectionFactory: async () => fakeConnection(callTool),
    });

    await client.connectWithPerson('someone');

    expect(callTool).toHaveBeenCalledWith('connect_with_person', {
      linkedin_username: 'someone',
    });
    const args = callTool.mock.calls[0]?.[1] as Record<string, unknown>;
    expect('note' in args).toBe(false);
  });

  it('always sends confirm_send:true on message sends', async () => {
    const callTool = vi.fn().mockResolvedValue(structured({ sent: true }));
    const client = new LinkedInMcp({
      connectionFactory: async () => fakeConnection(callTool),
    });

    await client.sendMessage('someone', 'hello');
    await client.replyToConversation('th_9', 'following up');

    expect(callTool).toHaveBeenNthCalledWith(1, 'send_message', {
      linkedin_username: 'someone',
      message: 'hello',
      confirm_send: true,
    });
    expect(callTool).toHaveBeenNthCalledWith(2, 'reply_to_conversation', {
      thread_id: 'th_9',
      message: 'following up',
      confirm_send: true,
    });
  });

  it('reconnects after a transport failure, honoring backoff', async () => {
    let nowMs = 0;
    const deadConn = fakeConnection(
      vi.fn().mockRejectedValue(new Error('EPIPE: broken pipe')),
    );
    const liveConn = fakeConnection(
      vi.fn().mockResolvedValue(structured({ status: 'connected' })),
    );
    const factory = vi
      .fn()
      .mockResolvedValueOnce(deadConn)
      .mockResolvedValueOnce(liveConn);
    const client = new LinkedInMcp({ connectionFactory: factory, now: () => nowMs });

    // First call: transport dies mid-call.
    await expect(client.connectWithPerson('a')).rejects.toThrow('EPIPE');

    // Immediately after: backoff forbids reconnecting.
    await expect(client.connectWithPerson('a')).rejects.toThrow(
      LinkedInMcpUnavailableError,
    );
    expect(factory).toHaveBeenCalledTimes(1);

    // After the backoff window: reconnects and succeeds.
    nowMs = 60_000;
    const result = await client.connectWithPerson('a');

    expect(result.status).toBe('connected');
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('keeps the connection on tool-level errors (isError envelope)', async () => {
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({
        isError: true,
        content: [{ type: 'text', text: 'profile not found' }],
      })
      .mockResolvedValueOnce(structured({ status: 'connected' }));
    const factory = vi.fn().mockResolvedValue(fakeConnection(callTool));
    const client = new LinkedInMcp({ connectionFactory: factory });

    await expect(client.connectWithPerson('ghost')).rejects.toThrow(
      LinkedInMcpToolError,
    );
    const result = await client.connectWithPerson('real-person');

    expect(result.status).toBe('connected');
    expect(factory).toHaveBeenCalledTimes(1); // no reconnect happened
  });

  it('close() shuts the connection down exactly once', async () => {
    const conn = fakeConnection(
      vi.fn().mockResolvedValue(structured({ status: 'connected' })),
    );
    const client = new LinkedInMcp({ connectionFactory: async () => conn });

    await client.connectWithPerson('a');
    await client.close();
    await client.close(); // second close is a no-op

    expect(conn.closed).toBe(true);
  });
});
