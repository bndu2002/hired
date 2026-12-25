/**
 * First-boot seeder for app settings.
 *
 * Writes default values for every setting the orchestrator / inbound poller
 * knows how to use, but ONLY when the key doesn't already exist (via
 * `setIfAbsent`). Running this on every boot is cheap and idempotent —
 * once Vandana edits a template through the Configure UI, re-boots won't
 * stomp her changes.
 *
 * Template variables (requirements.md § 4.6 is authoritative):
 *   - {{outreachEmployeeName}}  — the contact's first name (from splitName)
 *   - {{jobTitle}}              — from Job.jobTitle
 *   - {{companyName}}           — from Job.companyName
 *   - {{jobLink}}               — from Job.jobUrl (LinkedIn posting URL)
 *
 * There is no {{myName}} / {{yourName}} variable. The user's signature is
 * literal text in the template body — if Vandana changes her name she edits
 * the template, same as any other authored copy.
 */

import { logger } from '../logger.js';
import * as settingRepo from '../db/repositories/setting.repo.js';

// ─── default values ─────────────────────────────────────────────────────────

/**
 * ⚠ FLOW B INVARIANT ⚠
 *
 * This template is SEEDED into app_settings but intentionally NOT RENDERED
 * anywhere in the current pipeline. `orchestrator.runSendPhase` emits
 * `linkedin_connect_drafted` with an empty payload — LinkedIn connect
 * requests under Flow B (design.md § 11, D1-adjacent) are BARE, no custom
 * note. The user clicks LinkedIn's default Connect flow with no "Add a note"
 * text.
 *
 * The row exists so a future Configure Templates UI (Phase 4.3) can expose
 * it as a user-editable text alongside the DM template — but any code that
 * READS this value to render it on connect would silently violate Flow B.
 * If you need custom connect notes, that's a new design decision requiring
 * a spec update, not just a code wire-up.
 */
const DEFAULT_LINKEDIN_CONNECT_TEMPLATE =
  "Hi {{outreachEmployeeName}}, I'm applying for the {{jobTitle}} role at {{companyName}} ({{jobLink}}) and noticed your work there. Would love to connect to learn more about the team.";

/**
 * LinkedIn DM template — Vandana's own copy, pasted Nov 3 2026.
 *
 * The authoritative source is `.kiro/specs/hired/templates.md`. If you need
 * to change this, edit the spec file FIRST, then sync here (and PUT the new
 * value via /api/settings for already-booted servers so they pick up the
 * change without a reseed).
 *
 * Rule for the agent: never invent template text. Never guess. If this
 * constant is empty or missing, ASK VANDANA to paste it rather than filling
 * in your own copy.
 */
const DEFAULT_LINKEDIN_DM_TEMPLATE = `Hi {{outreachEmployeeName}},

I'm a full-stack developer (3+ yrs, Node.js/TypeScript/React/GraphQL) who ships production apps used by 7,000+ users, plus some hands-on AI work (agentic tools + RAG). I'm applying for {{jobTitle}} at {{companyName}} and it looks like a strong fit.

If you'd be open to referring me, I'd genuinely appreciate it — happy to share my resume too.

Here's the job link: {{jobLink}}

Thanks! Vandana`;

/**
 * Gmail body template — Vandana's own copy, pasted Nov 3 2026.
 *
 * Not yet wired: Gmail dispatch is Phase 4.4. Seeded now so that when the
 * send path lands, the template is already there. Same variables as the
 * LinkedIn DM.
 *
 * Open: Gmail subject line (`gmail.subject_template`) is NOT seeded —
 * Vandana hasn't given one yet and we must not guess. The Phase 4.4 build
 * will fail-closed if the subject setting is missing.
 */
const DEFAULT_GMAIL_BODY_TEMPLATE = `Hi {{outreachEmployeeName}},

I'm reaching out personally rather than sending a generic note. I'm a full-stack developer with 3+ years of experience building and shipping production web apps used by 7,000+ users — mostly with Node.js, TypeScript, React, GraphQL, and PostgreSQL. I've also built AI features like an agentic assistant and a RAG-powered Q&A bot, and I love learning fast and working alongside strong engineers.

I'm applying for {{jobTitle}} at {{companyName}}, and it looks like a genuinely great fit for my background. If you'd be comfortable referring me, I'd truly appreciate it — I know a referral carries your name, and I'd be glad to share my resume or answer anything to make it an easy call.

Here's the link to the job: {{jobLink}}

Thanks so much for considering it!

Best, Vandana`;

/**
 * LinkedIn follow-up template — derived from Vandana's example message,
 * confirmed Dec 4 2026 (templates.md § 4 is authoritative, audit trail there).
 * Rendered by the Phase 8.7 follow-up drafter after
 * `linkedin.followup_after_business_days` business days of silence on a sent
 * DM; approval-gated like every message-bearing send (D11).
 */
const DEFAULT_LINKEDIN_FOLLOWUP_TEMPLATE = `Hi {{outreachEmployeeName}},

I wanted to follow up on the {{jobTitle}} and see if there's any update. Still very keen on the role.`;

/** Round 2 — the graceful closer (Dec 25 2026, her approved wording). A
 *  different message from round 1 on purpose: repeating the same "any
 *  update?" text reads as a bot. Round 2 removes pressure and gives an
 *  easy out, which converts best as a final touch. */
const DEFAULT_LINKEDIN_FOLLOWUP_TEMPLATE_2 = `Hi {{outreachEmployeeName}}, just one last nudge on the {{jobTitle}} role at {{companyName}} — no worries at all if you can't help with this one. Thanks either way!`;

// ─── known keys (export for use elsewhere) ──────────────────────────────────

export const SETTING_KEYS = {
  linkedinConnectTemplate: 'linkedin.connect_template',
  linkedinDmTemplate: 'linkedin.dm_template',
  gmailBodyTemplate: 'gmail.body_template',
  // Note: gmail.subject_template is NOT in this map yet — Vandana hasn't
  // provided a subject line. Phase 4.4 (Gmail dispatch) will add this and
  // the orchestrator should fail-closed on a missing subject.

  // ─ D11 LinkedIn automation (design.md § 11, tasks.md § 8.1) ─
  linkedinFollowupTemplate: 'linkedin.followup_template',
  /** Round-2 follow-up (the final, softer nudge — max 2 rounds total). */
  linkedinFollowupTemplate2: 'linkedin.followup_template_2',
  linkedinAutomationEnabled: 'linkedin.automation_enabled',
  linkedinAutomationPausedReason: 'linkedin.automation_paused_reason',
  linkedinCapsConnectsPerDay: 'linkedin.caps.connects_per_day',
  linkedinCapsConnectsPerWeek: 'linkedin.caps.connects_per_week',
  linkedinCapsDmsPerDay: 'linkedin.caps.dms_per_day',
  linkedinCapsFollowupsPerDay: 'linkedin.caps.followups_per_day',
  linkedinSendWindow: 'linkedin.send_window',
  linkedinFollowupAfterBusinessDays: 'linkedin.followup_after_business_days',
  /** Business days of silence AFTER follow-up 1 before round 2 drafts. */
  linkedinFollowup2AfterBusinessDays: 'linkedin.followup2_after_business_days',
  /** Business days of silence on a WATCHED replied thread before a
   *  contextual nudge is drafted (Dec 25 2026 — the Ganesh lane). */
  linkedinNudgeAfterBusinessDays: 'linkedin.nudge_after_business_days',
  /** The account's LinkedIn display name, used to attribute message blocks
   *  when parsing conversation text (§ 8.5). Seeded empty; the poller
   *  resolves it once via get_my_profile and stores it here. Editable in
   *  Settings if the auto-resolve ever gets it wrong. */
  linkedinSelfDisplayName: 'linkedin.self_display_name',
  /** Rotation cursors for the poller's per-cycle page-visit budgets (§ 8.9
   *  live finding: oldest-first + a cap of 3 starves newer contacts when
   *  more than 3 are pending). Store the last-checked contact id; the next
   *  cycle resumes after it, wrapping. Not seeded — null means "start at
   *  the beginning". */
  linkedinPollAcceptanceCursor: 'linkedin.poll.acceptance_cursor',
  linkedinPollReplyCursor: 'linkedin.poll.reply_cursor',
  /** Rotation cursor for the watch pass (REPLIED threads, Dec 25 2026). */
  linkedinPollWatchCursor: 'linkedin.poll.watch_cursor',
  /** Lifecycle expiry windows (calendar days). Unaccepted invites stop
   *  being polled after the connect window (spec § 6: "30 days silent →
   *  DECLINED"); silent conversations after the reply window, counted
   *  from the LAST outbound (DM or follow-up), and only once the
   *  follow-up flow has finished. */
  linkedinExpireConnectAfterDays: 'linkedin.expire.connect_after_days',
  linkedinExpireReplyAfterDays: 'linkedin.expire.reply_after_days',
  /** Absolute path of the resume PDF on THIS machine (never committed —
   *  the repo is public). Empty = attachment feature off; the Approvals
   *  card hides its checkbox. */
  linkedinResumePath: 'linkedin.resume_path',
} as const;

// ─── seeder ─────────────────────────────────────────────────────────────────

/**
 * Insert defaults for any missing settings. Call once at boot, after the DB
 * client is ready and migrations have been applied. Safe to call repeatedly;
 * each call that lands on an existing key is a no-op.
 */
export async function seedDefaultSettings(): Promise<void> {
  const defaults: readonly { key: string; value: string }[] = [
    {
      key: SETTING_KEYS.linkedinConnectTemplate,
      value: DEFAULT_LINKEDIN_CONNECT_TEMPLATE,
    },
    {
      key: SETTING_KEYS.linkedinDmTemplate,
      value: DEFAULT_LINKEDIN_DM_TEMPLATE,
    },
    {
      key: SETTING_KEYS.gmailBodyTemplate,
      value: DEFAULT_GMAIL_BODY_TEMPLATE,
    },

    // ─ D11 LinkedIn automation defaults ─
    // automation_enabled seeds FALSE on purpose: automation never runs until
    // Vandana flips it on from the dashboard. Safe-off default.
    {
      key: SETTING_KEYS.linkedinFollowupTemplate,
      value: DEFAULT_LINKEDIN_FOLLOWUP_TEMPLATE,
    },
    { key: SETTING_KEYS.linkedinAutomationEnabled, value: 'false' },
    { key: SETTING_KEYS.linkedinAutomationPausedReason, value: '' },
    { key: SETTING_KEYS.linkedinCapsConnectsPerDay, value: '12' },
    { key: SETTING_KEYS.linkedinCapsConnectsPerWeek, value: '40' },
    { key: SETTING_KEYS.linkedinCapsDmsPerDay, value: '10' },
    { key: SETTING_KEYS.linkedinCapsFollowupsPerDay, value: '10' },
    {
      key: SETTING_KEYS.linkedinFollowupTemplate2,
      value: DEFAULT_LINKEDIN_FOLLOWUP_TEMPLATE_2,
    },
    { key: SETTING_KEYS.linkedinSendWindow, value: '09:30-19:30' },
    { key: SETTING_KEYS.linkedinFollowupAfterBusinessDays, value: '3' },
    // Round 2 waits longer than round 1 (3bd then 5bd) — a widening gap
    // reads less mechanical than a fixed drumbeat.
    { key: SETTING_KEYS.linkedinFollowup2AfterBusinessDays, value: '5' },
    { key: SETTING_KEYS.linkedinNudgeAfterBusinessDays, value: '5' },
    // Empty on purpose — resolved from the live LinkedIn session by the
    // poller (get_my_profile), never guessed.
    { key: SETTING_KEYS.linkedinSelfDisplayName, value: '' },
    { key: SETTING_KEYS.linkedinExpireConnectAfterDays, value: '30' },
    { key: SETTING_KEYS.linkedinExpireReplyAfterDays, value: '14' },
    // Empty on purpose — the user sets their local resume path explicitly.
    { key: SETTING_KEYS.linkedinResumePath, value: '' },
  ];

  let insertedCount = 0;
  for (const { key, value } of defaults) {
    const { inserted } = await settingRepo.setIfAbsent(key, value);
    if (inserted) {
      insertedCount += 1;
      logger.info({ key }, 'seeded default setting');
    }
  }

  if (insertedCount === 0) {
    logger.debug('settings seeder: nothing to seed (all keys already present)');
  } else {
    logger.info(
      { insertedCount, totalKeys: defaults.length },
      'settings seeder: inserted missing defaults',
    );
  }
}
