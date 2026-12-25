import { useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCheck,
  Clipboard,
  ClipboardCheck,
  ExternalLink,
  Linkedin,
  Loader2,
  Pause,
  Play,
  Send,
  Ban,
  Zap,
} from 'lucide-react';
import {
  useApproveDm,
  useApproveFollowup,
  useApproveNudge,
  useDismissFollowup,
  useDismissNudge,
} from '../../shared/api/approvals.js';
import {
  useAutomationStatus,
  usePauseAutomation,
  useResumeAutomation,
  type AutomationStatus,
} from '../../shared/api/linkedinAutomation.js';
import {
  useDraftAnyway,
  useLinkedinQueue,
  useMarkSent,
  useMarkSkipped,
  useRequeueConnect,
  type FollowupItem,
  type MarkSentKind,
  type NeedsReviewItem,
  type NudgeItem,
  type QueueConnectItem,
  type QueueDmItem,
  type UnverifiedSendItem,
} from '../../shared/api/linkedinQueue.js';
import { useGoogleAccounts } from '../../shared/api/googleAccounts.js';
import { Badge } from '../../shared/components/Badge.js';
import { Button } from '../../shared/components/Button.js';
import { useToast } from '../../shared/components/Toast.js';

/**
 * LinkedIn Queue / Approvals — the control surface for LinkedIn outreach.
 *
 * Two modes, decided by the D11 automation status (§ 8.6):
 *
 *   AUTOMATION MODE (MCP configured + kill switch on):
 *     Connect : contacts in CONNECT_DRAFTED are queued for auto-send — the
 *               Run modal's Send was their bulk approval (bare connects
 *               carry no message). Cards are informational.
 *     DM      : drafts wait for the human gate. The text is editable
 *               inline; "Approve" stores the EXACT text and the scheduler
 *               sends it within caps/window/jitter. Approved-but-unsent
 *               DMs stay visible and cancellable.
 *
 *   MANUAL MODE (automation off or MCP not configured):
 *     The original D1 flow — open LinkedIn yourself, send, mark it here.
 *
 * The status banner (pause/resume, paused reason, cap usage) renders
 * whenever the MCP server is configured, in both modes.
 */

type Tab = 'connect' | 'dm' | 'followup';

export function LinkedinQueuePage() {
  const [activeTab, setActiveTab] = useState<Tab>('connect');
  const queueQuery = useLinkedinQueue();
  const statusQuery = useAutomationStatus();

  const status = statusQuery.data;
  const automationOn = status?.mcpConfigured === true && status.enabled;

  const connectCount =
    (queueQuery.data?.connect.length ?? 0) +
    (queueQuery.data?.unverifiedSends.length ?? 0);
  const dmCount =
    (queueQuery.data?.dm.length ?? 0) +
    (queueQuery.data?.approvedDm.length ?? 0) +
    (queueQuery.data?.needsReview.length ?? 0);
  const followupCount =
    (queueQuery.data?.followupDrafts.length ?? 0) +
    (queueQuery.data?.approvedFollowups.length ?? 0) +
    (queueQuery.data?.nudgeDrafts.length ?? 0) +
    (queueQuery.data?.approvedNudges.length ?? 0);

  return (
    <div className="mx-auto max-w-3xl px-6 py-8">
      <header className="mb-6">
        <h1 className="text-xl font-semibold text-slate-900">
          {automationOn ? 'LinkedIn Approvals' : 'LinkedIn Queue'}
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          {automationOn
            ? 'Connects send automatically. DMs wait here for your approval — edit the text if you like, then approve; the agent sends it for you.'
            : 'Open each profile on LinkedIn, send the connect request or paste the draft, then mark it sent here. Nothing is sent automatically.'}
        </p>
      </header>

      <GmailTokenNotice />

      {status?.mcpConfigured === true && <AutomationBanner status={status} />}

      <TabStrip
        activeTab={activeTab}
        connectCount={connectCount}
        dmCount={dmCount}
        followupCount={followupCount}
        onChange={setActiveTab}
      />

      {queueQuery.isError && (
        <ErrorBanner message={queueQuery.error.message} />
      )}

      {queueQuery.isPending ? (
        <LoadingState />
      ) : activeTab === 'connect' ? (
        <ConnectList
          items={queueQuery.data?.connect ?? []}
          unverifiedSends={queueQuery.data?.unverifiedSends ?? []}
          automationOn={automationOn}
        />
      ) : activeTab === 'dm' ? (
        <DmList
          items={queueQuery.data?.dm ?? []}
          approvedItems={queueQuery.data?.approvedDm ?? []}
          needsReview={queueQuery.data?.needsReview ?? []}
          automationOn={automationOn}
          resumeConfigured={status?.resumeConfigured === true}
        />
      ) : (
        <FollowupList
          drafts={queueQuery.data?.followupDrafts ?? []}
          approved={queueQuery.data?.approvedFollowups ?? []}
          nudgeDrafts={queueQuery.data?.nudgeDrafts ?? []}
          approvedNudges={queueQuery.data?.approvedNudges ?? []}
          automationOn={automationOn}
        />
      )}
    </div>
  );
}

// ─── gmail token notice ─────────────────────────────────────────────────────

/** The Google OAuth app is in "Testing" status, so refresh tokens die
 *  exactly 7 days after consent (lived Dec 12-20 2026: acceptance emails
 *  went undetected for 8 days, silently). Amber from 2 days out, red once
 *  expired or when polling has actually gone quiet — so the reconnect
 *  happens BEFORE the blind spot, not after. Remove the 7-day math if the
 *  OAuth app is ever published. */
const GMAIL_TOKEN_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const GMAIL_WARN_BEFORE_MS = 2 * 24 * 60 * 60 * 1000;
/** The inbound poll runs every minute; hours of silence = actually broken. */
const GMAIL_POLL_STALE_MS = 3 * 60 * 60 * 1000;

function GmailTokenNotice() {
  const accountsQuery = useGoogleAccounts();
  const accounts = accountsQuery.data ?? [];
  if (accounts.length === 0) return null;

  const now = Date.now();
  const rows = accounts.map((a) => {
    const expiresAt = new Date(a.connectedAt).getTime() + GMAIL_TOKEN_LIFETIME_MS;
    const msLeft = expiresAt - now;
    const pollAge =
      a.lastPolledAt === null ? null : now - new Date(a.lastPolledAt).getTime();
    const pollingBroken =
      msLeft <= 0 || (pollAge !== null && pollAge > GMAIL_POLL_STALE_MS);
    return { account: a, msLeft, pollingBroken };
  });

  const broken = rows.filter((r) => r.pollingBroken);
  const expiring = rows.filter(
    (r) => !r.pollingBroken && r.msLeft <= GMAIL_WARN_BEFORE_MS,
  );
  if (broken.length === 0 && expiring.length === 0) return null;

  const describe = (msLeft: number) => {
    if (msLeft <= 0) return 'expired';
    const hours = Math.ceil(msLeft / (60 * 60 * 1000));
    return hours <= 48 ? `expires in ~${hours}h` : `expires soon`;
  };

  return (
    <div className="mb-4 space-y-2">
      {broken.length > 0 && (
        <div className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900">
          <div className="flex items-center gap-2 font-semibold">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            Gmail polling is DOWN — acceptances and replies via email are
            invisible right now
          </div>
          <p className="mt-1">
            {broken
              .map((r) => `${r.account.email} (${describe(r.msLeft)})`)
              .join(', ')}
            . Google expires tokens 7 days after connecting while the OAuth
            app is unpublished. Reconnect now:
          </p>
          <a
            href="/configure"
            className="mt-1 inline-block font-medium underline"
          >
            Configure → Connected accounts → Reconnect
          </a>
        </div>
      )}
      {expiring.length > 0 && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <div className="flex items-center gap-2 font-semibold">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            Gmail token{expiring.length > 1 ? 's' : ''} about to expire —
            reconnect to avoid a detection blind spot
          </div>
          <p className="mt-1">
            {expiring
              .map((r) => `${r.account.email} ${describe(r.msLeft)}`)
              .join(', ')}
            . A 30-second reconnect now keeps acceptance emails flowing.
          </p>
          <a
            href="/configure"
            className="mt-1 inline-block font-medium underline"
          >
            Configure → Connected accounts → Reconnect
          </a>
        </div>
      )}
    </div>
  );
}

// ─── automation banner ──────────────────────────────────────────────────────

/** Loud when the scheduler has not ticked recently — a sleeping laptop
 *  froze the whole agent for 17h on Dec 18 while the UI stayed green. */
function StaleAgentNotice({ lastTickAt }: { readonly lastTickAt: string | null }) {
  if (!lastTickAt) return null;
  const ageMs = Date.now() - new Date(lastTickAt).getTime();
  if (ageMs < 90 * 60 * 1000) return null;
  const hours = Math.round(ageMs / (60 * 60 * 1000) * 10) / 10;
  return (
    <div className="mt-1 rounded border border-red-300 bg-red-50 px-2 py-1 text-xs text-red-900">
      ⚠ No automation activity for {hours}h — the agent was likely asleep
      (laptop suspended?). Replies and sends did NOT happen in that window.
    </div>
  );
}

function capLine(status: AutomationStatus): string {
  const c = status.caps.connects;
  const d = status.caps.dms;
  const week =
    c.usedThisWeek !== undefined && c.weekLimit !== undefined
      ? ` (${c.usedThisWeek}/${c.weekLimit} this week)`
      : '';
  return `Connects ${c.usedToday}/${c.dayLimit} today${week} · DMs ${d.usedToday}/${d.dayLimit} today`;
}

function AutomationBanner({ status }: { readonly status: AutomationStatus }) {
  const pause = usePauseAutomation();
  const resume = useResumeAutomation();
  const { toast } = useToast();

  if (status.enabled) {
    return (
      <div className="mb-6 flex flex-wrap items-center gap-3 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">
        <Zap className="h-4 w-4 shrink-0 text-emerald-600" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <span className="font-semibold">Automation on.</span>{' '}
          {status.withinWindow
            ? `Sending inside ${status.sendWindow}.`
            : `Outside the ${status.sendWindow} window — sends resume when it opens.`}
          <div className="mt-0.5 text-xs text-emerald-700">
            {capLine(status)}
          </div>
          {status.failureStreak >= 3 && (
            <div className="mt-1 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900">
              ⚠ The last {status.failureStreak} send attempts failed
              {status.lastFailureReason
                ? ` (${status.lastFailureReason.slice(0, 140)})`
                : ''}{' '}
              — automation is stuck, not idle. Check the server logs / MCP
              browser.
            </div>
          )}
          {status.skipStreak >= 2 && (
            <div className="mt-1 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900">
              ⚠ {status.skipStreak} profiles skipped in a row
              {status.lastSkipReason
                ? ` (${status.lastSkipReason.slice(0, 120)})`
                : ''}{' '}
              — this is the LinkedIn-redesign signature, not normal. The
              skipped contacts may be perfectly connectable.
            </div>
          )}
          <StaleAgentNotice lastTickAt={status.lastTickAt} />
        </div>
        <Button
          variant="secondary"
          size="sm"
          disabled={pause.isPending}
          leading={
            pause.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Pause className="h-3.5 w-3.5" aria-hidden="true" />
            )
          }
          onClick={() =>
            pause.mutate(
              { reason: 'paused by user' },
              {
                onSuccess: () =>
                  toast('info', 'Automation paused. Nothing will send until you resume.'),
                onError: (err) => toast('error', `Pause failed: ${err.message}`),
              },
            )
          }
        >
          Pause
        </Button>
      </div>
    );
  }

  return (
    <div className="mb-6 flex flex-wrap items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
      <Pause className="h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <span className="font-semibold">Automation paused.</span>{' '}
        Manual queue flow is active below.
        {status.pausedReason && (
          <div className="mt-0.5 break-words text-xs text-amber-800">
            Reason: {status.pausedReason}
          </div>
        )}
      </div>
      <Button
        variant="primary"
        size="sm"
        disabled={resume.isPending}
        leading={
          resume.isPending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
          )
        }
        onClick={() =>
          resume.mutate(undefined, {
            onSuccess: () => toast('success', 'Automation resumed.'),
            onError: (err) => toast('error', `Resume failed: ${err.message}`),
          })
        }
      >
        Resume
      </Button>
      {resume.isError && (
        <div className="w-full text-xs text-rose-700">
          Couldn't resume: {resume.error.message}
        </div>
      )}
    </div>
  );
}

// ─── tabs ───────────────────────────────────────────────────────────────────

interface TabStripProps {
  readonly activeTab: Tab;
  readonly connectCount: number;
  readonly dmCount: number;
  readonly followupCount: number;
  readonly onChange: (tab: Tab) => void;
}

function TabStrip({
  activeTab,
  connectCount,
  dmCount,
  followupCount,
  onChange,
}: TabStripProps) {
  return (
    <div
      className="mb-6 flex gap-1 border-b border-slate-200"
      role="tablist"
      aria-label="Queue sections"
    >
      <TabButton
        active={activeTab === 'connect'}
        onClick={() => onChange('connect')}
        label="Connect"
        count={connectCount}
      />
      <TabButton
        active={activeTab === 'dm'}
        onClick={() => onChange('dm')}
        label="DM"
        count={dmCount}
      />
      <TabButton
        active={activeTab === 'followup'}
        onClick={() => onChange('followup')}
        label="Follow-up"
        count={followupCount}
      />
    </div>
  );
}

interface TabButtonProps {
  readonly active: boolean;
  readonly onClick: () => void;
  readonly label: string;
  readonly count: number;
}

function TabButton({ active, onClick, label, count }: TabButtonProps) {
  const base =
    '-mb-px flex items-center gap-2 border-b-2 px-3 py-2 text-sm font-medium transition-colors';
  const activeClasses = 'border-slate-900 text-slate-900';
  const inactiveClasses =
    'border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-700';
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={`${base} ${active ? activeClasses : inactiveClasses}`}
    >
      {label}
      <span
        className={
          'inline-flex min-w-5 items-center justify-center rounded-full px-1.5 text-xs ' +
          (active
            ? 'bg-slate-900 text-white'
            : 'bg-slate-100 text-slate-600')
        }
      >
        {count}
      </span>
    </button>
  );
}

// ─── lists ──────────────────────────────────────────────────────────────────

function ConnectList({
  items,
  unverifiedSends,
  automationOn,
}: {
  readonly items: readonly QueueConnectItem[];
  readonly unverifiedSends: readonly UnverifiedSendItem[];
  readonly automationOn: boolean;
}) {
  if (items.length === 0 && unverifiedSends.length === 0) {
    return (
      <EmptyState
        title="No pending connects"
        hint="Items appear here after you Send on a run. The agent writes them in CONNECT_DRAFTED; this tab lists them."
      />
    );
  }
  return (
    <div className="space-y-6">
      {unverifiedSends.length > 0 && (
        <section>
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-red-700">
            Unverified sends — LinkedIn shows no pending invite
          </h2>
          <ul className="space-y-3">
            {unverifiedSends.map((item) => (
              <li key={item.contactId}>
                <UnverifiedSendCard item={item} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {items.length > 0 && (
        <ul className="space-y-3">
          {items.map((item) => (
            <li key={item.contactId}>
              <ConnectCard item={item} automationOn={automationOn} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A send our DB believed in but LinkedIn's own Sent-invitations ledger
 *  does not list (Dec 20 2026 reconciliation): expired, withdrawn, or
 *  never actually sent. Loud by design — this is the exact failure class
 *  that silently drained the queue during the Dec 17-19 redesign. */
function UnverifiedSendCard({ item }: { readonly item: UnverifiedSendItem }) {
  const requeue = useRequeueConnect();
  const { toast } = useToast();
  const flaggedDate = new Date(item.flaggedAt).toLocaleString();

  return (
    <div className="rounded-lg border border-red-300 bg-red-50 p-4">
      <div className="flex items-start gap-3">
        <AlertCircle
          className="mt-0.5 h-5 w-5 shrink-0 text-red-500"
          aria-hidden="true"
        />
        <ContactHeader
          name={item.name}
          title={item.title}
          companyName={item.companyName}
          jobTitle={item.jobTitle}
        />
        <Badge tone="danger">UNVERIFIED</Badge>
      </div>
      <p className="mt-3 text-sm text-red-900">
        Our records say a connect request was sent, but LinkedIn&apos;s Sent
        invitations page does not list {item.name}
        {item.profileDegree ? ` (profile shows ${item.profileDegree}-degree)` : ''}.
        The invite likely expired, was withdrawn, or never actually went out.
        Flagged {flaggedDate}.
      </p>
      <div className="mt-3 flex items-center gap-2">
        <Button
          variant="secondary"
          disabled={requeue.isPending}
          onClick={() => {
            requeue.mutate(
              { contactId: item.contactId },
              {
                onSuccess: () =>
                  toast(
                    'success',
                    `${item.name} re-queued — a fresh connect will go out.`,
                  ),
                onError: (err) =>
                  toast('error', `Re-queue failed: ${err.message}`),
              },
            );
          }}
        >
          {requeue.isPending ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : null}
          Re-queue connect
        </Button>
        <a
          href={item.linkedinUrl}
          target="_blank"
          rel="noreferrer"
          className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-red-800 hover:underline"
        >
          Check on LinkedIn
          <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </a>
      </div>
    </div>
  );
}

function DmList({
  items,
  approvedItems,
  needsReview,
  automationOn,
  resumeConfigured,
}: {
  readonly items: readonly QueueDmItem[];
  readonly approvedItems: readonly QueueDmItem[];
  readonly needsReview: readonly NeedsReviewItem[];
  readonly automationOn: boolean;
  readonly resumeConfigured: boolean;
}) {
  if (
    items.length === 0 &&
    approvedItems.length === 0 &&
    needsReview.length === 0
  ) {
    return (
      <EmptyState
        title="No DMs ready to send"
        hint="A DM lands here after someone accepts your connect request. The agent auto-drafts the message against your Configure template."
      />
    );
  }
  return (
    <div className="space-y-6">
      {needsReview.length > 0 && (
        <section>
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-amber-700">
            Needs review — employer mismatch
          </h2>
          <ul className="space-y-3">
            {needsReview.map((item) => (
              <li key={item.contactId}>
                <NeedsReviewCard item={item} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {items.length > 0 && (
        <ul className="space-y-3">
          {items.map((item) => (
            <li key={item.contactId}>
              {automationOn ? (
                <ApprovalDmCard item={item} resumeConfigured={resumeConfigured} />
              ) : (
                <DmCard item={item} />
              )}
            </li>
          ))}
        </ul>
      )}
      {approvedItems.length > 0 && (
        <section>
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
            Approved — waiting to send
          </h2>
          <ul className="space-y-3">
            {approvedItems.map((item) => (
              <li key={item.contactId}>
                <ApprovedDmCard item={item} automationOn={automationOn} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function FollowupList({
  drafts,
  approved,
  nudgeDrafts,
  approvedNudges,
  automationOn,
}: {
  readonly drafts: readonly FollowupItem[];
  readonly approved: readonly FollowupItem[];
  readonly nudgeDrafts: readonly NudgeItem[];
  readonly approvedNudges: readonly NudgeItem[];
  readonly automationOn: boolean;
}) {
  if (
    drafts.length === 0 &&
    approved.length === 0 &&
    nudgeDrafts.length === 0 &&
    approvedNudges.length === 0
  ) {
    return (
      <EmptyState
        title="No follow-ups due"
        hint="A follow-up drafts itself when a sent DM has had no reply for your configured number of business days (Configure → follow-up cadence). It waits here for your approval."
      />
    );
  }
  return (
    <div className="space-y-6">
      {nudgeDrafts.length > 0 && (
        <section>
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-sky-700">
            Conversation nudges — drafted from the thread
          </h2>
          <ul className="space-y-3">
            {nudgeDrafts.map((item) => (
              <li key={item.contactId}>
                <NudgeDraftCard item={item} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {drafts.length > 0 && (
        <ul className="space-y-3">
          {drafts.map((item) => (
            <li key={item.contactId}>
              <FollowupDraftCard item={item} />
            </li>
          ))}
        </ul>
      )}
      {(approved.length > 0 || approvedNudges.length > 0) && (
        <section>
          <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
            Approved — waiting to send
          </h2>
          <ul className="space-y-3">
            {approved.map((item) => (
              <li key={item.contactId}>
                <ApprovedFollowupCard item={item} automationOn={automationOn} />
              </li>
            ))}
            {approvedNudges.map((item) => (
              <li key={`nudge-${item.contactId}`}>
                <ApprovedNudgeCard item={item} automationOn={automationOn} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** A stalled replied thread's contextual nudge: their last message shown
 *  above the editable LLM draft — wording AND timing judged together.
 *  Nothing sends without the approval below (Dec 25 2026). */
function NudgeDraftCard({ item }: { readonly item: NudgeItem }) {
  const approve = useApproveNudge();
  const dismiss = useDismissNudge();
  const { toast } = useToast();
  const [text, setText] = useState(item.draft);

  return (
    <div className="rounded-lg border border-sky-300 bg-sky-50 p-4">
      <div className="flex items-start gap-3">
        <Linkedin
          className="mt-0.5 h-5 w-5 shrink-0 text-sky-500"
          aria-hidden="true"
        />
        <ContactHeader
          name={item.name}
          title={item.title}
          companyName={item.companyName}
          jobTitle={item.jobTitle}
        />
        <Badge tone="info">THREAD STALLED</Badge>
      </div>

      {item.basedOnSnippet && (
        <div className="mt-3 rounded-md border border-sky-200 bg-white px-3 py-2 text-xs text-slate-600">
          <span className="font-semibold text-slate-700">
            Their last message:
          </span>{' '}
          {item.basedOnSnippet.slice(0, 280)}
        </div>
      )}

      <textarea
        className="mt-2 w-full resize-y rounded-md border border-slate-200 bg-white p-3 font-sans text-sm leading-relaxed text-slate-700 focus:border-slate-400 focus:outline-none"
        rows={Math.min(6, Math.max(2, text.split('\n').length + 1))}
        value={text}
        onChange={(e) => setText(e.target.value)}
        aria-label={`Nudge draft for ${item.name}`}
      />
      <div className="mt-1 text-xs text-slate-500">
        Drafted by the agent from this conversation. Edit freely — the exact
        text you approve is what gets sent into the thread.
      </div>

      <div className="mt-3 flex items-center gap-2">
        <Button
          disabled={approve.isPending || !text.trim()}
          onClick={() =>
            approve.mutate(
              { contactId: item.contactId, text },
              {
                onSuccess: () =>
                  toast('success', `Nudge to ${item.name} approved — the agent will send it.`),
                onError: (err) => toast('error', `Approve failed: ${err.message}`),
              },
            )
          }
        >
          {approve.isPending ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <Send className="h-4 w-4" aria-hidden="true" />
          )}
          Approve nudge
        </Button>
        <Button
          variant="ghost"
          disabled={dismiss.isPending}
          onClick={() =>
            dismiss.mutate(
              { contactId: item.contactId },
              {
                onSuccess: () =>
                  toast('info', `Nudges stopped for ${item.name} — the thread stays watched.`),
                onError: (err) => toast('error', `Dismiss failed: ${err.message}`),
              },
            )
          }
        >
          <Ban className="h-4 w-4" aria-hidden="true" />
          Don&apos;t nudge
        </Button>
      </div>
    </div>
  );
}

function ApprovedNudgeCard({
  item,
  automationOn,
}: {
  readonly item: NudgeItem;
  readonly automationOn: boolean;
}) {
  const dismiss = useDismissNudge();
  const { toast } = useToast();

  return (
    <div className="rounded-lg border border-emerald-200 bg-white p-4">
      <div className="flex items-start gap-3">
        <Linkedin
          className="mt-0.5 h-5 w-5 shrink-0 text-slate-400"
          aria-hidden="true"
        />
        <ContactHeader
          name={item.name}
          title={item.title}
          companyName={item.companyName}
          jobTitle={item.jobTitle}
        />
        <Badge tone="success">
          {automationOn ? 'NUDGE APPROVED — SENDING SOON' : 'NUDGE APPROVED — PAUSED'}
        </Badge>
      </div>
      <pre className="mt-3 whitespace-pre-wrap rounded-md border border-slate-100 bg-slate-50 p-3 font-sans text-sm leading-relaxed text-slate-700">
        {item.draft}
      </pre>
      <div className="mt-3">
        <Button
          variant="ghost"
          size="sm"
          disabled={dismiss.isPending}
          onClick={() =>
            dismiss.mutate(
              { contactId: item.contactId },
              {
                onSuccess: () => toast('info', `Nudge to ${item.name} cancelled.`),
                onError: (err) => toast('error', `Cancel failed: ${err.message}`),
              },
            )
          }
          title="Cancel this approved nudge before the agent sends it."
        >
          <Ban className="h-3.5 w-3.5" aria-hidden="true" />
          Cancel
        </Button>
      </div>
    </div>
  );
}

// ─── shared card header ─────────────────────────────────────────────────────

interface ContactHeaderProps {
  readonly name: string;
  readonly title: string | null;
  readonly companyName: string;
  readonly jobTitle: string;
}

function ContactHeader({
  name,
  title,
  companyName,
  jobTitle,
}: ContactHeaderProps) {
  return (
    <div className="min-w-0 flex-1">
      <div className="truncate text-sm font-semibold text-slate-900">
        {name}
      </div>
      {title && (
        <div className="truncate text-xs text-slate-500">{title}</div>
      )}
      <div className="mt-1 text-xs text-slate-500">
        Re:{' '}
        <span className="font-medium text-slate-700">{jobTitle}</span> at{' '}
        <span className="font-medium text-slate-700">{companyName}</span>
      </div>
    </div>
  );
}

// ─── connect card ───────────────────────────────────────────────────────────

/** Loud per-contact failure strip: ≥2 failed attempts at this stage in
 *  48h means stuck, not slow (Dec 19 2026 failure-visibility). */
function StuckNotice({
  item,
  action,
}: {
  readonly item: QueueConnectItem;
  readonly action?: React.ReactNode;
}) {
  if ((item.stuckCount ?? 0) < 2) return null;
  return (
    <div className="mt-2 rounded border border-red-300 bg-red-50 px-2 py-1.5 text-xs text-red-900">
      <span className="font-semibold">
        ⚠ Stuck — {item.stuckCount} failed attempts.
      </span>{' '}
      {item.lastFailureReason ? item.lastFailureReason.slice(0, 160) : ''}
      {item.lastFailureAt
        ? ` (last tried ${new Date(item.lastFailureAt).toLocaleString()})`
        : ''}
      {action ? <div className="mt-1.5">{action}</div> : null}
    </div>
  );
}

function ConnectCard({
  item,
  automationOn,
}: {
  readonly item: QueueConnectItem;
  readonly automationOn: boolean;
}) {
  const markSent = useMarkSent();
  const { toast } = useToast();

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4">
      <div className="flex items-start gap-3">
        <Linkedin
          className="mt-0.5 h-5 w-5 shrink-0 text-slate-400"
          aria-hidden="true"
        />
        <ContactHeader
          name={item.name}
          title={item.title}
          companyName={item.companyName}
          jobTitle={item.jobTitle}
        />
        {automationOn ? (
          <Badge tone="success" title="The agent will send this bare connection request within your caps and send window.">
            AUTO-SEND QUEUED
          </Badge>
        ) : (
          <Badge tone="warning">CONNECT_DRAFTED</Badge>
        )}
      </div>

      <StuckNotice
        item={item}
        action={
          <Button
            variant="secondary"
            size="sm"
            disabled={markSent.isPending}
            onClick={() =>
              markSent.mutate(
                { contactId: item.contactId, kind: 'connect' },
                {
                  onSuccess: () =>
                    toast('success', `${item.name} marked connect-sent.`),
                  onError: (err) =>
                    toast('error', `Mark sent failed: ${err.message}`),
                },
              )
            }
            title="Use after sending the connection request yourself on LinkedIn — syncs the pipeline past the stuck automation."
          >
            I sent it manually
          </Button>
        }
      />

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          leading={<ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />}
          onClick={() =>
            window.open(item.linkedinUrl, '_blank', 'noopener,noreferrer')
          }
        >
          Open on LinkedIn
        </Button>
        {!automationOn && (
          <Button
            variant="primary"
            size="sm"
            leading={
              markSent.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
              )
            }
            disabled={markSent.isPending}
            onClick={() =>
              markSent.mutate(
                { contactId: item.contactId, kind: 'connect' },
                {
                  onSuccess: () =>
                    toast('success', `Connect to ${item.name} marked sent.`),
                },
              )
            }
          >
            Mark connect sent
          </Button>
        )}
      </div>

      {markSent.isError && (
        <MutationErrorRow error={markSent.error} kind="connect" />
      )}
    </div>
  );
}

// ─── approval DM card (automation mode) ─────────────────────────────────────

/** A CONNECTED contact whose DM draft was blocked: their LinkedIn profile
 *  names a different current employer than the job's company. The user
 *  decides — message them anyway, or skip (no DM, contact → SKIPPED). */
function NeedsReviewCard({ item }: { readonly item: NeedsReviewItem }) {
  const draftAnyway = useDraftAnyway();
  const markSkipped = useMarkSkipped();
  const { toast } = useToast();

  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 p-4">
      <div className="flex items-start gap-3">
        <AlertCircle
          className="mt-0.5 h-5 w-5 shrink-0 text-amber-500"
          aria-hidden="true"
        />
        <ContactHeader
          name={item.name}
          title={item.title}
          companyName={item.companyName}
          jobTitle={item.jobTitle}
        />
        <Badge tone="warning">EMPLOYER MISMATCH</Badge>
      </div>
      <p className="mt-3 text-sm text-amber-900">
        Their LinkedIn profile says they currently work at{' '}
        <strong>{item.profileCompany}</strong>
        {item.allCurrent.length > 1
          ? ` (also: ${item.allCurrent.slice(1).join(', ')})`
          : ''}
        , but this job is at <strong>{item.companyName}</strong>. No DM was
        drafted — asking the wrong person for a referral is how the Sathya
        mix-up happened.
      </p>
      <div className="mt-3 flex items-center gap-2">
        <Button
          variant="secondary"
          disabled={draftAnyway.isPending}
          onClick={() => {
            draftAnyway.mutate(
              { contactId: item.contactId },
              {
                onSuccess: () =>
                  toast('success', `Draft created for ${item.name} — review it below.`),
                onError: (err) =>
                  toast('error', `Draft failed: ${err.message}`),
              },
            );
          }}
        >
          {draftAnyway.isPending ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : null}
          Draft anyway
        </Button>
        <Button
          variant="ghost"
          disabled={markSkipped.isPending}
          onClick={() => {
            markSkipped.mutate(
              { contactId: item.contactId, kind: 'dm' },
              {
                onSuccess: () => toast('info', `${item.name} skipped.`),
                onError: (err) => toast('error', `Skip failed: ${err.message}`),
              },
            );
          }}
        >
          <Ban className="h-4 w-4" aria-hidden="true" />
          Skip — wrong person
        </Button>
        <a
          href={item.linkedinUrl}
          target="_blank"
          rel="noreferrer"
          className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-amber-800 hover:underline"
        >
          Check profile
          <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </a>
      </div>
    </div>
  );
}

function ApprovalDmCard({
  item,
  resumeConfigured,
}: {
  readonly item: QueueDmItem;
  readonly resumeConfigured: boolean;
}) {
  const approve = useApproveDm();
  const markSkipped = useMarkSkipped();
  const { toast } = useToast();
  const [text, setText] = useState(item.draft);
  const [confirmingSkip, setConfirmingSkip] = useState(false);
  // Default ON when a resume path is configured: sharing the resume with
  // the referral ask is the common case; untick per-contact to skip it.
  const [attachResume, setAttachResume] = useState(resumeConfigured);

  const edited = text !== item.draft;

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4">
      <div className="flex items-start gap-3">
        <Linkedin
          className="mt-0.5 h-5 w-5 shrink-0 text-slate-400"
          aria-hidden="true"
        />
        <ContactHeader
          name={item.name}
          title={item.title}
          companyName={item.companyName}
          jobTitle={item.jobTitle}
        />
        <Badge tone="info">AWAITING APPROVAL</Badge>
      </div>

      {item.employerCheck === 'verified' && (
        <p className="mt-2 text-xs text-emerald-700">
          ✓ Employer verified — their profile names {item.profileCompany ?? item.companyName} as current employer.
        </p>
      )}
      {item.employerCheck === 'unverifiable' && (
        <p className="mt-2 text-xs text-amber-700">
          ⚠ Employer not verified — their profile gave nothing parseable. Double-check they actually work at {item.companyName} before approving.
        </p>
      )}
      {item.employerCheck === 'override' && (
        <p className="mt-2 text-xs text-amber-700">
          ⚠ You overrode an employer mismatch for this contact — their profile names a different current employer than {item.companyName}.
        </p>
      )}

      {/* Editable draft — what you approve is exactly what sends. */}
      <textarea
        className="mt-3 w-full resize-y rounded-md border border-slate-200 bg-slate-50 p-3 font-sans text-sm leading-relaxed text-slate-700 focus:border-slate-400 focus:outline-none"
        rows={Math.min(10, Math.max(4, text.split('\n').length + 1))}
        value={text}
        onChange={(e) => setText(e.target.value)}
        aria-label={`DM draft for ${item.name}`}
      />
      <div className="mt-1 text-xs text-slate-400">
        {edited ? 'Edited — the edited text is what will be sent.' : 'This exact text will be sent after you approve.'}
      </div>

      {confirmingSkip ? (
        <SkipConfirmRow
          name={item.name}
          pending={markSkipped.isPending}
          onCancel={() => setConfirmingSkip(false)}
          onConfirm={() =>
            markSkipped.mutate(
              { contactId: item.contactId, kind: 'dm' },
              { onSuccess: () => setConfirmingSkip(false) },
            )
          }
        />
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            size="sm"
            leading={
              approve.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <CheckCheck className="h-3.5 w-3.5" aria-hidden="true" />
              )
            }
            disabled={approve.isPending || text.trim().length === 0}
            onClick={() =>
              approve.mutate(
                attachResume
                  ? { contactId: item.contactId, text, attachResume: true }
                  : { contactId: item.contactId, text },
                {
                  onSuccess: () =>
                    toast(
                      'success',
                      `DM to ${item.name} approved — the agent will send it${attachResume ? ' with your resume' : ''}.`,
                    ),
                  onError: (err) => toast('error', `Approve failed: ${err.message}`),
                },
              )
            }
          >
            Approve — agent sends it
          </Button>
          {resumeConfigured && (
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-slate-600">
              <input
                type="checkbox"
                checked={attachResume}
                onChange={(e) => setAttachResume(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-300"
              />
              Attach resume (sent as a file right after the DM)
            </label>
          )}
          <Button
            variant="secondary"
            size="sm"
            leading={<ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />}
            onClick={() =>
              window.open(item.linkedinUrl, '_blank', 'noopener,noreferrer')
            }
          >
            Open on LinkedIn
          </Button>
          <Button
            variant="ghost"
            size="sm"
            leading={<Ban className="h-3.5 w-3.5" aria-hidden="true" />}
            onClick={() => setConfirmingSkip(true)}
            title="Decide not to send this DM. Marks the contact SKIPPED (terminal)."
          >
            Skip
          </Button>
        </div>
      )}

      {approve.isError && (
        <div className="mt-3 flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 p-2 text-xs text-rose-800">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <div>Couldn't approve. {approve.error.message}</div>
        </div>
      )}
      {markSkipped.isError && (
        <SkipErrorRow error={markSkipped.error} name={item.name} />
      )}
    </div>
  );
}

// ─── approved DM card (queued for the scheduler) ────────────────────────────

/** Sync action for a stuck approved DM the user delivered by hand on
 *  linkedin.com: records linkedin_dm_sent (manual) so the pipeline moves
 *  on and the poller tracks the thread for replies. */
function MarkDmSentManually({ item }: { readonly item: QueueDmItem }) {
  const markSent = useMarkSent();
  const { toast } = useToast();
  return (
    <Button
      variant="secondary"
      size="sm"
      disabled={markSent.isPending}
      onClick={() =>
        markSent.mutate(
          { contactId: item.contactId, kind: 'dm' },
          {
            onSuccess: () =>
              toast('success', `${item.name} marked DM-sent — poller will pick up the thread.`),
            onError: (err) => toast('error', `Mark sent failed: ${err.message}`),
          },
        )
      }
      title="Use after sending the message yourself on LinkedIn — syncs the pipeline past the stuck automation."
    >
      I sent it manually
    </Button>
  );
}

function ApprovedDmCard({
  item,
  automationOn,
}: {
  readonly item: QueueDmItem;
  readonly automationOn: boolean;
}) {
  const markSkipped = useMarkSkipped();
  const [confirmingSkip, setConfirmingSkip] = useState(false);

  return (
    <div className="rounded-lg border border-emerald-200 bg-white p-4">
      <div className="flex items-start gap-3">
        <Linkedin
          className="mt-0.5 h-5 w-5 shrink-0 text-slate-400"
          aria-hidden="true"
        />
        <ContactHeader
          name={item.name}
          title={item.title}
          companyName={item.companyName}
          jobTitle={item.jobTitle}
        />
        <Badge
          tone="success"
          title={
            automationOn
              ? 'The agent will send this within your caps and send window.'
              : 'Approved, but automation is paused — it sends when you resume.'
          }
        >
          {automationOn ? 'APPROVED — SENDING SOON' : 'APPROVED — PAUSED'}
        </Badge>
      </div>

      <StuckNotice
        item={item}
        action={<MarkDmSentManually item={item} />}
      />

      <pre className="mt-3 whitespace-pre-wrap rounded-md border border-slate-100 bg-slate-50 p-3 font-sans text-sm leading-relaxed text-slate-700">
        {item.draft}
      </pre>

      {confirmingSkip ? (
        <SkipConfirmRow
          name={item.name}
          pending={markSkipped.isPending}
          onCancel={() => setConfirmingSkip(false)}
          onConfirm={() =>
            markSkipped.mutate(
              { contactId: item.contactId, kind: 'dm' },
              { onSuccess: () => setConfirmingSkip(false) },
            )
          }
        />
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            leading={<Ban className="h-3.5 w-3.5" aria-hidden="true" />}
            onClick={() => setConfirmingSkip(true)}
            title="Cancel this approved DM before the agent sends it. Marks the contact SKIPPED (terminal)."
          >
            Cancel send
          </Button>
        </div>
      )}

      {markSkipped.isError && (
        <SkipErrorRow error={markSkipped.error} name={item.name} />
      )}
    </div>
  );
}

// ─── follow-up cards (§ 8.7) ─────────────────────────────────────────────────

function FollowupDraftCard({ item }: { readonly item: FollowupItem }) {
  const approve = useApproveFollowup();
  const dismiss = useDismissFollowup();
  const { toast } = useToast();
  const [text, setText] = useState(item.draft);
  const [confirmingDismiss, setConfirmingDismiss] = useState(false);

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4">
      <div className="flex items-start gap-3">
        <Linkedin
          className="mt-0.5 h-5 w-5 shrink-0 text-slate-400"
          aria-hidden="true"
        />
        <ContactHeader
          name={item.name}
          title={item.title}
          companyName={item.companyName}
          jobTitle={item.jobTitle}
        />
        <Badge
          tone="info"
          {...(item.dueAt
            ? { title: `Became due ${new Date(item.dueAt).toLocaleString()}` }
            : {})}
        >
          FOLLOW-UP {item.round} OF {item.maxRounds}
        </Badge>
      </div>

      <textarea
        className="mt-3 w-full resize-y rounded-md border border-slate-200 bg-slate-50 p-3 font-sans text-sm leading-relaxed text-slate-700 focus:border-slate-400 focus:outline-none"
        rows={Math.min(8, Math.max(3, text.split('\n').length + 1))}
        value={text}
        onChange={(e) => setText(e.target.value)}
        aria-label={`Follow-up draft for ${item.name}`}
      />
      <div className="mt-1 text-xs text-slate-400">
        This exact text will be sent into the existing DM thread after you
        approve.
      </div>

      {confirmingDismiss ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-md border border-rose-200 bg-rose-50 p-2 text-sm text-rose-800">
          <span className="font-medium">Dismiss this follow-up?</span>
          <span className="text-xs text-rose-700">
            No follow-up will ever be sent to {item.name}. The contact itself
            is unaffected.
          </span>
          <div className="ml-auto flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              disabled={dismiss.isPending}
              onClick={() => setConfirmingDismiss(false)}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              disabled={dismiss.isPending}
              leading={
                dismiss.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                )
              }
              onClick={() =>
                dismiss.mutate(
                  { contactId: item.contactId },
                  { onSuccess: () => setConfirmingDismiss(false) },
                )
              }
            >
              Yes, dismiss
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            size="sm"
            leading={
              approve.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <CheckCheck className="h-3.5 w-3.5" aria-hidden="true" />
              )
            }
            disabled={approve.isPending || text.trim().length === 0}
            onClick={() =>
              approve.mutate(
                { contactId: item.contactId, text },
                {
                  onSuccess: () =>
                    toast('success', `Follow-up to ${item.name} approved — the agent will send it.`),
                  onError: (err) => toast('error', `Approve failed: ${err.message}`),
                },
              )
            }
          >
            Approve — agent sends it
          </Button>
          <Button
            variant="ghost"
            size="sm"
            leading={<Ban className="h-3.5 w-3.5" aria-hidden="true" />}
            onClick={() => setConfirmingDismiss(true)}
            title="Never follow up with this contact. The contact's own status is unaffected."
          >
            Dismiss
          </Button>
        </div>
      )}

      {approve.isError && (
        <div className="mt-3 flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 p-2 text-xs text-rose-800">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <div>Couldn't approve the follow-up. {approve.error.message}</div>
        </div>
      )}
      {dismiss.isError && (
        <div className="mt-3 flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 p-2 text-xs text-rose-800">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <div>Couldn't dismiss the follow-up. {dismiss.error.message}</div>
        </div>
      )}
    </div>
  );
}

function ApprovedFollowupCard({
  item,
  automationOn,
}: {
  readonly item: FollowupItem;
  readonly automationOn: boolean;
}) {
  const dismiss = useDismissFollowup();

  return (
    <div className="rounded-lg border border-emerald-200 bg-white p-4">
      <div className="flex items-start gap-3">
        <Linkedin
          className="mt-0.5 h-5 w-5 shrink-0 text-slate-400"
          aria-hidden="true"
        />
        <ContactHeader
          name={item.name}
          title={item.title}
          companyName={item.companyName}
          jobTitle={item.jobTitle}
        />
        <Badge tone="success">
          {automationOn
            ? `ROUND ${item.round} APPROVED — SENDING SOON`
            : `ROUND ${item.round} APPROVED — PAUSED`}
        </Badge>
      </div>

      <pre className="mt-3 whitespace-pre-wrap rounded-md border border-slate-100 bg-slate-50 p-3 font-sans text-sm leading-relaxed text-slate-700">
        {item.draft}
      </pre>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          variant="ghost"
          size="sm"
          disabled={dismiss.isPending}
          leading={
            dismiss.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Ban className="h-3.5 w-3.5" aria-hidden="true" />
            )
          }
          onClick={() => dismiss.mutate({ contactId: item.contactId })}
          title="Cancel this approved follow-up before the agent sends it."
        >
          Cancel send
        </Button>
      </div>

      {dismiss.isError && (
        <div className="mt-3 flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 p-2 text-xs text-rose-800">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <div>Couldn't cancel the follow-up. {dismiss.error.message}</div>
        </div>
      )}
    </div>
  );
}

// ─── manual DM card (fallback mode — the original D1 flow) ──────────────────

function DmCard({ item }: { readonly item: QueueDmItem }) {
  const markSent = useMarkSent();
  const markSkipped = useMarkSkipped();
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);
  // Two-click Skip: first click arms a confirmation row, second click fires
  // the mutation. Avoids a misclick turning into a quiet state transition
  // on a terminal state (SKIPPED). Local state only — nothing persisted.
  const [confirmingSkip, setConfirmingSkip] = useState(false);

  async function copyDraft() {
    try {
      await navigator.clipboard.writeText(item.draft);
      setCopied(true);
      // Reset the Copied! label after 2s so repeat clicks give feedback.
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can fail in insecure contexts. localhost is secure,
      // so this branch is defensive — show the label anyway, user is likely
      // on a weird setup.
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4">
      <div className="flex items-start gap-3">
        <Linkedin
          className="mt-0.5 h-5 w-5 shrink-0 text-slate-400"
          aria-hidden="true"
        />
        <ContactHeader
          name={item.name}
          title={item.title}
          companyName={item.companyName}
          jobTitle={item.jobTitle}
        />
        <Badge tone="info">DM_DRAFTED</Badge>
      </div>

      {/* Rendered draft — pre so the newlines in templates render as-is. */}
      <pre className="mt-3 whitespace-pre-wrap rounded-md border border-slate-100 bg-slate-50 p-3 font-sans text-sm leading-relaxed text-slate-700">
        {item.draft}
      </pre>

      {confirmingSkip ? (
        <SkipConfirmRow
          name={item.name}
          pending={markSkipped.isPending}
          onCancel={() => setConfirmingSkip(false)}
          onConfirm={() =>
            markSkipped.mutate(
              { contactId: item.contactId, kind: 'dm' },
              { onSuccess: () => setConfirmingSkip(false) },
            )
          }
        />
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            leading={
              copied ? (
                <ClipboardCheck
                  className="h-3.5 w-3.5 text-emerald-600"
                  aria-hidden="true"
                />
              ) : (
                <Clipboard className="h-3.5 w-3.5" aria-hidden="true" />
              )
            }
            onClick={copyDraft}
          >
            {copied ? 'Copied' : 'Copy draft'}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            leading={
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            }
            onClick={() =>
              window.open(item.linkedinUrl, '_blank', 'noopener,noreferrer')
            }
          >
            Open on LinkedIn
          </Button>
          <Button
            variant="primary"
            size="sm"
            leading={
              markSent.isPending ? (
                <Loader2
                  className="h-3.5 w-3.5 animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
              )
            }
            disabled={markSent.isPending}
            onClick={() =>
              markSent.mutate(
                { contactId: item.contactId, kind: 'dm' },
                {
                  onSuccess: () => toast('success', `DM to ${item.name} marked sent.`),
                },
              )
            }
          >
            Mark DM sent
          </Button>
          <Button
            variant="ghost"
            size="sm"
            leading={<Ban className="h-3.5 w-3.5" aria-hidden="true" />}
            onClick={() => setConfirmingSkip(true)}
            title="Decide not to send this DM. Marks the contact SKIPPED (terminal)."
          >
            Skip
          </Button>
        </div>
      )}

      {markSent.isError && (
        <MutationErrorRow error={markSent.error} kind="dm" />
      )}
      {markSkipped.isError && (
        <SkipErrorRow error={markSkipped.error} name={item.name} />
      )}
    </div>
  );
}

// ─── sub-UI ────────────────────────────────────────────────────────────────

function SkipConfirmRow({
  name,
  pending,
  onCancel,
  onConfirm,
}: {
  readonly name: string;
  readonly pending: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 rounded-md border border-rose-200 bg-rose-50 p-2 text-sm text-rose-800">
      <span className="font-medium">Skip {name}?</span>
      <span className="text-xs text-rose-700">
        Status flips to SKIPPED. No DM will be sent.
      </span>
      <div className="ml-auto flex items-center gap-1.5">
        <Button variant="ghost" size="sm" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          variant="danger"
          size="sm"
          leading={
            pending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Ban className="h-3.5 w-3.5" aria-hidden="true" />
            )
          }
          disabled={pending}
          onClick={onConfirm}
        >
          Yes, skip
        </Button>
      </div>
    </div>
  );
}

function EmptyState({
  title,
  hint,
}: {
  readonly title: string;
  readonly hint: string;
}) {
  return (
    <div className="rounded-lg border border-dashed border-slate-200 bg-white px-6 py-10 text-center">
      <div className="text-sm font-medium text-slate-700">{title}</div>
      <p className="mx-auto mt-2 max-w-md text-xs text-slate-500">{hint}</p>
    </div>
  );
}

function LoadingState() {
  return (
    <div className="flex items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-6 py-10 text-sm text-slate-500">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      Loading queue…
    </div>
  );
}

function ErrorBanner({ message }: { readonly message: string }) {
  return (
    <div className="mb-4 flex items-start gap-3 rounded-lg border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div>Couldn't load the queue. {message}</div>
    </div>
  );
}

function MutationErrorRow({
  error,
  kind,
}: {
  readonly error: Error;
  readonly kind: MarkSentKind;
}) {
  return (
    <div className="mt-3 flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 p-2 text-xs text-rose-800">
      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <div>
        Couldn't mark {kind === 'dm' ? 'DM' : 'connect'} sent. {error.message}
      </div>
    </div>
  );
}

function SkipErrorRow({
  error,
  name,
}: {
  readonly error: Error;
  readonly name: string;
}) {
  return (
    <div className="mt-3 flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 p-2 text-xs text-rose-800">
      <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <div>
        Couldn't skip {name}. {error.message}
      </div>
    </div>
  );
}
