/**
 * Fixture tests for the MCP raw-text parsers (tasks.md § 8.5).
 *
 * Fixtures are SYNTHETIC — modeled on LinkedIn's known en-US innerText
 * structure (the MCP server pins its browser to en-US). The § 8.9 live
 * drill validates them against real captures; divergences get folded back
 * in here. Every parser must fail towards "no signal".
 */

import { describe, expect, it } from 'vitest';
import {
  extractDisplayNameFromProfile,
  extractThreadId,
  getSection,
  parseConversationForReply,
  parseInboxThreadRefs,
  parseProfileDegree,
  parseThreadMessages,
} from '../linkedinMcpParsers.js';

// ─── getSection ──────────────────────────────────────────────────────────────

describe('getSection', () => {
  it('pulls a named section', () => {
    expect(
      getSection({ url: 'x', sections: { main_profile: 'hello' } }, 'main_profile'),
    ).toBe('hello');
  });

  it.each([
    [null],
    [undefined],
    ['text'],
    [{ sections: {} }],
    [{ sections: { other: 'x' } }],
    [{ sections: { main_profile: '' } }],
  ])('returns null for %j', (result) => {
    expect(getSection(result, 'main_profile')).toBeNull();
  });
});

// ─── profile degree ──────────────────────────────────────────────────────────

const PROFILE_ACCEPTED = `Aviskha Kalita
Aviskha Kalita
· 1st
Senior Technical Recruiter at Uplers
Guwahati, Assam, India
Message
More
About`;

const PROFILE_PENDING = `Rohit Mehta
Rohit Mehta
· 3rd
Engineering Manager
Bengaluru, Karnataka, India
Pending, click to withdraw invitation sent to Rohit Mehta
Message
More`;

const PROFILE_SECOND = `Priya Nair
Priya Nair
· 2nd
Talent Acquisition Lead
Connect
Message`;

describe('parseProfileDegree', () => {
  it('detects 1st degree (accepted)', () => {
    expect(parseProfileDegree(PROFILE_ACCEPTED)).toBe('first');
  });

  it('detects a11y "1st degree connection" text', () => {
    expect(parseProfileDegree('Name\n1st degree connection\nHeadline')).toBe(
      'first',
    );
  });

  it('detects a still-pending invite', () => {
    expect(parseProfileDegree(PROFILE_PENDING)).toBe('pending');
  });

  it('2nd degree with Connect button → unknown (no signal)', () => {
    expect(parseProfileDegree(PROFILE_SECOND)).toBe('unknown');
  });

  it('never false-positives on "21st" or "1st Floor" in headlines', () => {
    expect(
      parseProfileDegree('Name\nBuilding 21st century teams\n1st Floor, Tower B'),
    ).toBe('unknown');
  });

  it('ignores "1st" mentions beyond the top card', () => {
    const deepMention = `${'filler\n'.repeat(80)}· 1st`;
    expect(parseProfileDegree(deepMention)).toBe('unknown');
  });

  it('empty text → unknown', () => {
    expect(parseProfileDegree('')).toBe('unknown');
  });
});

// ─── inbox thread refs ───────────────────────────────────────────────────────

describe('parseInboxThreadRefs / extractThreadId', () => {
  const refs = {
    inbox: [
      {
        kind: 'conversation',
        url: '/messaging/thread/2-abc123DEF==/',
        context: 'inbox',
        text: 'Aviskha Kalita',
      },
      {
        kind: 'conversation',
        url: '/messaging/thread/2-xyz789==/',
        context: 'inbox',
        // no text — participant name missing, must be dropped
      },
      { kind: 'profile', url: '/in/someone/', text: 'Someone Else' },
      'garbage',
    ],
  };

  it('parses thread id + participant pairs, dropping unusable rows', () => {
    expect(parseInboxThreadRefs(refs)).toEqual([
      { threadId: '2-abc123DEF==', participantName: 'Aviskha Kalita' },
    ]);
  });

  it('tolerates a bare array and absolute URLs', () => {
    expect(
      parseInboxThreadRefs([
        {
          kind: 'conversation',
          url: 'https://www.linkedin.com/messaging/thread/2-qq==/?x=1',
          text: ' Priya Nair ',
        },
      ]),
    ).toEqual([{ threadId: '2-qq==', participantName: 'Priya Nair' }]);
  });

  it.each([[undefined], [null], [{}], [{ inbox: 'not-a-list' }]])(
    'returns [] for %j',
    (input) => {
      expect(parseInboxThreadRefs(input)).toEqual([]);
    },
  );

  it('extractThreadId returns null for non-thread URLs', () => {
    expect(extractThreadId('/in/someone/')).toBeNull();
  });
});

// ─── conversation reply parsing ──────────────────────────────────────────────

const SELF = 'Vandana Sharma';
const CONTACT = 'Aviskha Kalita';

/** Our DM is the last message — no reply yet. */
const THREAD_NO_REPLY = `Today
${SELF}
${SELF}  10:30 AM
Hi Aviskha, I came across the Full Stack Developer role at Uplers...`;

/** They replied after our DM. */
const THREAD_WITH_REPLY = `Dec 3
${SELF}
${SELF}  10:30 AM
Hi Aviskha, I came across the Full Stack Developer role at Uplers...
Today
${CONTACT}
${CONTACT}  9:12 AM
Hi Vandana, thanks for reaching out!
Let me check with the hiring team and get back to you.`;

/** They replied, then we answered — their message is no longer the last. */
const THREAD_WE_ANSWERED = `${SELF}
Hi Aviskha, I came across the role...
${CONTACT}
Thanks for reaching out!
${SELF}
Great — looking forward to it.`;

describe('parseConversationForReply', () => {
  it('no reply yet → not inbound (contact never messaged)', () => {
    const r = parseConversationForReply(THREAD_NO_REPLY, CONTACT, SELF);
    expect(r.inbound).toBe(false);
    expect(r.reason).toBe('no_contact_message');
  });

  it('reply after our DM → inbound with their message as snippet', () => {
    const r = parseConversationForReply(THREAD_WITH_REPLY, CONTACT, SELF);
    expect(r.inbound).toBe(true);
    expect(r.snippet).toBe(
      'Hi Vandana, thanks for reaching out! Let me check with the hiring team and get back to you.',
    );
  });

  it('we answered their reply → not inbound (nothing new for us)', () => {
    const r = parseConversationForReply(THREAD_WE_ANSWERED, CONTACT, SELF);
    expect(r.inbound).toBe(false);
    expect(r.reason).toBe('own_message_last');
  });

  it('timestamps/date separators never leak into the snippet', () => {
    const thread = `${SELF}\nour msg\n${CONTACT}\nToday\n9:12 AM\nactual reply text\nSeen by Aviskha Kalita`;
    const r = parseConversationForReply(thread, CONTACT, SELF);
    expect(r.inbound).toBe(true);
    expect(r.snippet).toBe('actual reply text');
  });

  it('contact header with no content beneath → not inbound (empty snippet)', () => {
    const thread = `${SELF}\nour msg\n${CONTACT}\n10:00 AM`;
    const r = parseConversationForReply(thread, CONTACT, SELF);
    expect(r.inbound).toBe(false);
    expect(r.reason).toBe('empty_snippet');
  });

  it('long replies are truncated to the snippet cap', () => {
    const thread = `${SELF}\nour msg\n${CONTACT}\n${'word '.repeat(200)}`;
    const r = parseConversationForReply(thread, CONTACT, SELF);
    expect(r.inbound).toBe(true);
    expect(r.snippet.length).toBeLessThanOrEqual(300);
  });

  it('names containing regex metacharacters are matched literally', () => {
    const contact = 'Anu (A.) D’Souza'; // parens + dot
    const thread = `${SELF}\nour msg\n${contact}\nyes, happy to refer you`;
    const r = parseConversationForReply(thread, contact, SELF);
    expect(r.inbound).toBe(true);
    expect(r.snippet).toBe('yes, happy to refer you');
  });

  it('REAL capture from the 8.9 drill: reply extracted clean, quick-reply chips stripped', () => {
    // Verbatim thread text as the MCP returned it during the live drill
    // (contact 124) — the fixture the synthetic ones were validated against.
    const realThread = [
      'TODAY',
      'Vandana Sharma sent the following message at 9:01 PM',
      'View Vandana’s profile',
      'Vandana Sharma   9:01 PM',
      '',
      'Hi Shubham Mishra,',
      '',
      "I'm a full-stack developer (3+ yrs, Node.js/TypeScript/React/GraphQL)...",
      '',
      'Thanks! Vandana',
      '',
      'Shubham Mishra sent the following messages at 9:09 PM',
      'View Shubham’s profile',
      'Shubham Mishra  9:09 PM',
      '',
      'Sure , happy to refer you. can you send me your resume ?',
      '',
      'Reply to conversation with “Sure”',
      'Sure',
      'Reply to conversation with “Hi, Shubham”',
      'Hi, Shubham',
      'Reply to conversation with “Here you go”',
      'Here you go',
    ].join('\n');

    const r = parseConversationForReply(
      realThread,
      'Shubham Mishra',
      'Vandana Sharma',
    );

    expect(r.inbound).toBe(true);
    expect(r.snippet).toBe(
      'Sure , happy to refer you. can you send me your resume ?',
    );
  });

  it('a chip-lookalike line NOT preceded by its aria line stays in the snippet', () => {
    // "Sure" as actual message content must survive the chip filter.
    const thread = `${SELF}\nour msg\n${CONTACT}\nSure`;
    const r = parseConversationForReply(thread, CONTACT, SELF);
    expect(r.inbound).toBe(true);
    expect(r.snippet).toBe('Sure');
  });

  it('missing self name → fail safe, never inbound', () => {
    const r = parseConversationForReply(THREAD_WITH_REPLY, CONTACT, '');
    expect(r.inbound).toBe(false);
    expect(r.reason).toBe('empty_text');
  });

  it('empty thread text → fail safe', () => {
    expect(parseConversationForReply('', CONTACT, SELF).inbound).toBe(false);
  });
});

// ─── thread message parsing (Happy-parity bubbles) ──────────────────────────

describe('parseThreadMessages', () => {
  const REAL_THREAD = [
    'TODAY',
    'Vandana Sharma sent the following message at 9:01 PM',
    'View Vandana’s profile',
    'Vandana Sharma   9:01 PM',
    '',
    'Hi Shubham Mishra,',
    '',
    "I'm a full-stack developer (3+ yrs)...",
    '',
    'Thanks! Vandana',
    '',
    'Shubham Mishra sent the following messages at 9:09 PM',
    'View Shubham’s profile',
    'Shubham Mishra  9:09 PM',
    '',
    'Sure , happy to refer you. can you send me your resume ?',
    '',
    'Reply to conversation with “Sure”',
    'Sure',
    'Reply to conversation with “Hi, Shubham”',
    'Hi, Shubham',
  ].join('\n');

  it('parses the real drill capture into chrome-free bubbles', () => {
    const msgs = parseThreadMessages(REAL_THREAD, 'Shubham Mishra', 'Vandana Sharma');

    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toMatchObject({
      sender: 'you',
      senderName: 'Vandana Sharma',
      at: 'Today · 9:01 PM',
    });
    expect(msgs[0]?.body).toBe(
      "Hi Shubham Mishra,\n\nI'm a full-stack developer (3+ yrs)...\n\nThanks! Vandana",
    );
    expect(msgs[1]).toMatchObject({
      sender: 'them',
      at: 'Today · 9:09 PM',
      body: 'Sure , happy to refer you. can you send me your resume ?',
    });
    // No chrome anywhere: profile links, chips, header sentences.
    const all = msgs.map((m) => m.body).join('\n');
    expect(all).not.toMatch(/View .*profile|Reply to conversation|sent the following/);
  });

  it('multi-day threads carry each day as context', () => {
    const thread = [
      'Dec 3',
      'Vandana Sharma  10:00 AM',
      'first message',
      'TODAY',
      'Aviskha Kalita  9:12 AM',
      'second message',
    ].join('\n');

    const msgs = parseThreadMessages(thread, 'Aviskha Kalita', 'Vandana Sharma');

    expect(msgs[0]?.at).toBe('Dec 3 · 10:00 AM');
    expect(msgs[1]?.at).toBe('Today · 9:12 AM');
  });

  it('unattributable content before any header → [] (raw-text fallback)', () => {
    expect(
      parseThreadMessages('mystery line\nVandana Sharma\nhello', 'A B', 'Vandana Sharma'),
    ).toEqual([]);
  });

  it('missing self name → [] (never guess attribution)', () => {
    expect(parseThreadMessages(REAL_THREAD, 'Shubham Mishra', '')).toEqual([]);
  });

  it('a chip lookalike inside a message body survives', () => {
    const thread = ['Vandana Sharma  1:00 PM', 'Sure', 'see you then'].join('\n');
    const msgs = parseThreadMessages(thread, 'X Y', 'Vandana Sharma');
    expect(msgs[0]?.body).toBe('Sure\nsee you then');
  });
});

// ─── own display name extraction ─────────────────────────────────────────────

describe('extractDisplayNameFromProfile', () => {
  it('takes the first non-empty line (the profile H1)', () => {
    expect(extractDisplayNameFromProfile('\n\nVandana Sharma\nheadline')).toBe(
      'Vandana Sharma',
    );
  });

  it.each([
    [''],
    ['\n\n'],
    ['x'], // too short to be a display name
    [`${'a'.repeat(81)}`], // too long
    ['LinkedIn\nVandana Sharma'], // chrome leakage
    ['Skip to main content'],
  ])('rejects %j', (text) => {
    expect(extractDisplayNameFromProfile(text)).toBeNull();
  });
});
