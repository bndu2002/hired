/**
 * Pure parsers for linkedin-mcp-server raw-text results (D11, tasks.md § 8.5).
 *
 * The MCP server is built for LLM consumption: profile, inbox and
 * conversation tools return cleaned `innerText` sections, not structured
 * data. These parsers turn that text into the three narrow facts the poller
 * needs:
 *
 *   1. profile main text  → connection degree (acceptance detection)
 *   2. inbox references   → thread id per participant name
 *   3. conversation text  → "did the contact message us after our last send?"
 *
 * LOCALE CONTRACT: the MCP server forces its browser context to en-US
 * (core/browser.py), so matching English strings like "1st" and "Pending"
 * here is matching the server's own guaranteed output locale, not the
 * user's personal LinkedIn setting.
 *
 * CONSERVATISM CONTRACT: every parser fails towards "no signal". A missed
 * acceptance or reply is caught later (Gmail notification path stays on as
 * the secondary signal; the next poll retries) — a false positive would
 * corrupt the event log. Fixtures below are synthetic, modeled on LinkedIn's
 * known DOM text; the § 8.9 live drill validates them against real captures
 * and any divergence gets folded back into the fixtures.
 */

import { z } from 'zod';

// ─── shared: sections extraction ─────────────────────────────────────────────

const SectionsSchema = z
  .object({ sections: z.record(z.string()).optional() })
  .passthrough();

/** Pull one named raw-text section out of an MCP tool result, or null. */
export function getSection(result: unknown, name: string): string | null {
  const parsed = SectionsSchema.safeParse(result);
  if (!parsed.success) return null;
  const text = parsed.data.sections?.[name];
  return typeof text === 'string' && text.length > 0 ? text : null;
}

// ─── 1. profile → connection degree ──────────────────────────────────────────

export type ProfileDegree = 'first' | 'pending' | 'unknown';

/** Only the top card can carry the degree badge; don't scan the whole page
 *  (an "about" section mentioning "1st" must not read as an acceptance). */
const TOP_CARD_LINES = 60;

/**
 * Detect the viewer's relationship to a profile from its main-page text.
 *
 *   'first'   — the "· 1st" degree badge (or "1st degree connection" a11y
 *               text) is present: they accepted. Anchored match, so "21st"
 *               or "1st Floor" in a headline never false-positives.
 *   'pending' — the Pending invite control is visible.
 *   'unknown' — neither signal found; callers treat as "no change".
 */
export function parseProfileDegree(mainProfileText: string): ProfileDegree {
  const lines = mainProfileText
    .split('\n')
    .slice(0, TOP_CARD_LINES)
    .map((l) => l.trim());

  for (const line of lines) {
    if (/^·?\s*1st$/.test(line)) return 'first';
    if (/\b1st degree connection\b/i.test(line)) return 'first';
  }
  for (const line of lines) {
    // The Pending control renders as "Pending" (button text) or
    // "Pending, click to withdraw invitation sent to …" (aria text).
    if (/^Pending\b/.test(line)) return 'pending';
  }
  return 'unknown';
}

// ─── 2. inbox references → thread ids ────────────────────────────────────────

export interface InboxThreadRef {
  readonly threadId: string;
  readonly participantName: string;
}

const ReferenceSchema = z
  .object({
    kind: z.string(),
    url: z.string(),
    text: z.string().optional(),
  })
  .passthrough();

const THREAD_URL_RE = /\/messaging\/thread\/([^/?#]+)/;

/** Extract the thread id from a messaging thread URL (relative or absolute). */
export function extractThreadId(url: string): string | null {
  const m = url.match(THREAD_URL_RE);
  return m?.[1] ?? null;
}

/**
 * Parse `get_inbox`'s click-derived conversation references into
 * (threadId, participantName) pairs. The server returns references keyed by
 * section name (`{ inbox: Reference[] }`); a bare array is tolerated too.
 * Rows without a participant name or parseable thread id are dropped —
 * matching to contacts needs both.
 */
export function parseInboxThreadRefs(references: unknown): InboxThreadRef[] {
  const list: unknown = Array.isArray(references)
    ? references
    : typeof references === 'object' &&
        references !== null &&
        Array.isArray((references as Record<string, unknown>)['inbox'])
      ? (references as Record<string, unknown>)['inbox']
      : [];

  const out: InboxThreadRef[] = [];
  for (const raw of list as unknown[]) {
    const parsed = ReferenceSchema.safeParse(raw);
    if (!parsed.success) continue;
    const ref = parsed.data;
    if (ref.kind !== 'conversation') continue;
    const threadId = extractThreadId(ref.url);
    const participantName = ref.text?.trim();
    if (!threadId || !participantName) continue;
    out.push({ threadId, participantName });
  }
  return out;
}

// ─── 3. conversation text → inbound reply detection ──────────────────────────

export interface ConversationReplyParse {
  /** True only when the contact's message block is the LAST block in the
   *  thread (i.e. they messaged after our most recent send). */
  readonly inbound: boolean;
  /** The contact's latest message text (truncated); '' when not inbound. */
  readonly snippet: string;
  /** Why the parse decided what it decided — logged for observability. */
  readonly reason:
    | 'contact_last'
    | 'own_message_last'
    | 'no_contact_message'
    | 'empty_snippet'
    | 'empty_text';
}

const SNIPPET_MAX_CHARS = 300;

/** Lines that are thread chrome, not message content. */
const NOISE_LINE_RES: readonly RegExp[] = [
  /^(Today|Yesterday)$/i,
  /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/i,
  /^[A-Z][a-z]{2} \d{1,2}(, \d{4})?$/, // "Dec 3" / "Dec 3, 2026"
  /^\d{1,2}:\d{2}\s?(AM|PM)?$/i,
  /^(sent the following messages? at .*|View .*’?s profile|View profile)$/i,
  /^Seen by .*$/i,
];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A "name line" opens a message block in LinkedIn's thread innerText: the
 * sender's display name alone on a line, or followed by separator + time
 * ("Name · 10:30 AM", "Name sent the following message at 10:30 AM").
 */
function isNameLine(line: string, name: string): boolean {
  if (line === name) return true;
  if (!line.startsWith(name)) return false;
  const rest = line.slice(name.length);
  return /^\s*(·|,|sent the following|\d{1,2}:\d{2})/.test(rest);
}

/**
 * Decide whether the contact has messaged us since our last send, and pull
 * their latest message as the snippet.
 *
 * Mechanism: find the LAST message-block header for each participant. If the
 * contact's is later than ours, the thread ends with their message → inbound.
 * Requires BOTH display names: without `selfName`, our own message content
 * after the contact's header would be mistaken for their reply, so the caller
 * must resolve the user's display name first (fail-safe: skip, don't guess).
 */
export function parseConversationForReply(
  conversationText: string,
  contactName: string,
  selfName: string,
): ConversationReplyParse {
  const contact = contactName.trim();
  const self = selfName.trim();
  if (!conversationText.trim() || !contact || !self) {
    return { inbound: false, snippet: '', reason: 'empty_text' };
  }

  const lines = conversationText.split('\n').map((l) => l.trim());

  let lastContactIdx = -1;
  let lastSelfIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (isNameLine(line, contact)) lastContactIdx = i;
    if (isNameLine(line, self)) lastSelfIdx = i;
  }

  if (lastContactIdx === -1) {
    return { inbound: false, snippet: '', reason: 'no_contact_message' };
  }
  if (lastSelfIdx > lastContactIdx) {
    return { inbound: false, snippet: '', reason: 'own_message_last' };
  }

  // Collect the contact's message content: lines after their last header
  // until the next header (either sender) or end of thread, minus chrome.
  const nameOnlyRe = new RegExp(
    `^(${escapeRegExp(contact)}|${escapeRegExp(self)})$`,
  );
  const parts: string[] = [];
  let skipIfEquals: string | null = null;
  for (let i = lastContactIdx + 1; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (isNameLine(line, contact) || isNameLine(line, self)) break;
    if (!line) continue;
    // Quick-reply suggestion chips render as PAIRS in the thread innerText
    // (real capture, 8.9 drill): an aria line `Reply to conversation with
    // “Sure”` followed by the bare chip text `Sure`. Skip both — the bare
    // text alone is indistinguishable from message content.
    if (skipIfEquals !== null && line === skipIfEquals) {
      skipIfEquals = null;
      continue;
    }
    skipIfEquals = null;
    // Explicit annotation: chip feeds skipIfEquals, whose narrowing feeds
    // back into `line` via the === check above — without the annotation,
    // TS sees a circular inference and errors with TS7022.
    const chip: RegExpMatchArray | null = line.match(
      /^Reply to conversation with [“"](.+)[”"]$/,
    );
    if (chip) {
      skipIfEquals = chip[1] ?? null;
      continue;
    }
    if (nameOnlyRe.test(line)) continue;
    if (NOISE_LINE_RES.some((re) => re.test(line))) continue;
    parts.push(line);
  }

  const snippet = parts.join(' ').slice(0, SNIPPET_MAX_CHARS).trim();
  if (!snippet) {
    return { inbound: false, snippet: '', reason: 'empty_snippet' };
  }
  return { inbound: true, snippet, reason: 'contact_last' };
}

// ─── 4. conversation text → structured messages (thread bubbles) ────────────

export interface ThreadMessage {
  readonly sender: 'you' | 'them';
  readonly senderName: string;
  /** Display text like "Today · 9:01 PM"; null when no time was visible. */
  readonly at: string | null;
  readonly body: string;
}

/** Date-separator lines in the thread (en-US): give day context to times. */
const DATE_SEPARATOR_RES: readonly RegExp[] = [
  /^(TODAY|YESTERDAY)$/i,
  /^(MONDAY|TUESDAY|WEDNESDAY|THURSDAY|FRIDAY|SATURDAY|SUNDAY)$/i,
  /^[A-Z][a-z]{2} \d{1,2}(, \d{4})?$/,
];

const TIME_RE = /\d{1,2}:\d{2}\s?(?:AM|PM)?/i;

function titleCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

/** Extract a time from a message-block header line, if one is visible. */
function headerTime(line: string, name: string): string | null {
  const rest = line.slice(name.length);
  const m = rest.match(TIME_RE);
  return m ? m[0] : null;
}

/**
 * Parse a cleaned conversation snapshot into chrome-free message bubbles —
 * ONLY the actual message text, the way Happy Agent renders a thread. All
 * the innerText chrome ("View X's profile", standalone timestamps, "Seen
 * by", quick-reply chip pairs) is stripped; date separators become day
 * context on each message's time.
 *
 * Fail-safe by contract: anything unattributable (missing names, a thread
 * format we haven't captured) returns [] and the caller falls back to the
 * raw snapshot text — degraded display, never a wrong attribution.
 */
export function parseThreadMessages(
  conversationText: string,
  contactName: string,
  selfName: string,
): ThreadMessage[] {
  const contact = contactName.trim();
  const self = selfName.trim();
  if (!conversationText.trim() || !contact || !self) return [];

  const lines = conversationText.split('\n').map((l) => l.trim());
  const messages: ThreadMessage[] = [];

  let current: {
    sender: 'you' | 'them';
    senderName: string;
    at: string | null;
    body: string[];
  } | null = null;
  let dayContext: string | null = null;
  let skipIfEquals: string | null = null;

  const flush = (): void => {
    if (!current) return;
    // Collapse runs of blank lines into paragraph breaks.
    const body = current.body
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (body) {
      messages.push({
        sender: current.sender,
        senderName: current.senderName,
        at: current.at,
        body,
      });
    }
    current = null;
  };

  for (const line of lines) {
    if (!line) {
      if (current) current.body.push('');
      continue;
    }

    if (DATE_SEPARATOR_RES.some((re) => re.test(line))) {
      dayContext = titleCase(line);
      continue;
    }

    const isSelfHeader = isNameLine(line, self);
    const isContactHeader = isNameLine(line, contact);
    if (isSelfHeader || isContactHeader) {
      const name = isSelfHeader ? self : contact;
      const sender: 'you' | 'them' = isSelfHeader ? 'you' : 'them';
      const time = headerTime(line, name);
      const at = time ? (dayContext ? `${dayContext} · ${time}` : time) : null;
      // LinkedIn renders TWO header lines per block ("X sent the following
      // messages at …" then "X  9:01 PM"). A header for the same sender
      // with no body collected yet refines the current block instead of
      // opening an empty one.
      if (current && current.sender === sender && current.body.join('').trim() === '') {
        if (at) current.at = at;
      } else {
        flush();
        current = { sender, senderName: name, at, body: [] };
      }
      continue;
    }

    // Quick-reply chip pairs (see parseConversationForReply).
    if (skipIfEquals !== null && line === skipIfEquals) {
      skipIfEquals = null;
      continue;
    }
    skipIfEquals = null;
    const chip: RegExpMatchArray | null = line.match(
      /^Reply to conversation with [“"](.+)[”"]$/,
    );
    if (chip) {
      skipIfEquals = chip[1] ?? null;
      continue;
    }

    if (NOISE_LINE_RES.some((re) => re.test(line))) continue;

    // Content before any header can't be attributed — bail to the raw
    // fallback rather than guess.
    if (!current) return [];
    current.body.push(line);
  }
  flush();

  return messages;
}

// ─── 5. own profile → display name ───────────────────────────────────────────

/**
 * Pull the account's display name from `get_my_profile`'s main text: the
 * first non-empty line is the profile's H1 (the person's name). Sanity-gated
 * so chrome leakage never becomes a "name"; null means "could not resolve"
 * and the caller skips reply parsing rather than guessing.
 */
export function extractDisplayNameFromProfile(
  mainProfileText: string,
): string | null {
  const first = mainProfileText
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!first) return null;
  if (first.length < 2 || first.length > 80) return null;
  if (/linkedin|notification|search|skip to/i.test(first)) return null;
  return first;
}
