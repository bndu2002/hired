import { useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  ExternalLink,
  Linkedin,
  Loader2,
  Mail,
  Pause,
  Search,
  Send,
  User,
  Users,
  Zap,
} from 'lucide-react';
import {
  useActivity,
  useMarkInterview,
  useSendReply,
  useSetThreadWatch,
  useSuggestReply,
  type ActivityContact,
  type ActivityJob,
  type LinkedinStatus,
  type RunStatus,
} from '../../shared/api/activity.js';
import { useAutomationStatus } from '../../shared/api/linkedinAutomation.js';
import { Badge } from '../../shared/components/Badge.js';
import {
  MessageViewerPill,
  PinnedMessagePanel,
} from './MessageViewer.js';

/**
 * My Activity — the "where do I stand across every job?" page.
 *
 * One endpoint feeds everything: `GET /api/activity`. The server already
 * groups runs by job URL (one row per unique job, however many Run Agent
 * clicks landed on it) and dedupes contacts across runs — see
 * `services/activity.ts`. Filters (search, status, date range) are
 * client-side in v1; data volume is small (≪ 100 jobs). When the list
 * grows we'll push the filters server-side with query params.
 *
 * State owned here (versus in sub-components):
 *   - search / filter inputs (page-level)
 *   - which job rows are expanded (per-page). Keyed by `jobKey` (string)
 *     because `jobKey` is the stable identity across refetches.
 *   - which (contact, channel) pairs have pinned message panels. The
 *     server-side dedup gives each contact a stable `contactId` (the
 *     representative row's id), so pin keys don't thrash across polls.
 *
 * The popover open/close state lives inside MessageViewerPill — it's a
 * per-pill UX detail (click-outside, hover intent) with no cross-row
 * invariants.
 *
 * See .kiro/specs/hired/my-activity-brief.md for the full UX spec.
 */

type Tab = 'all' | 'responses' | 'interviews';
type StatusFilter = 'all' | 'success' | 'in_progress' | 'failed';
type SentimentFilter = 'all' | 'POSITIVE' | 'NEGATIVE';

/** Key for the pinned-panel set: contactId + channel together are unique. */
function pinKey(contactId: number, channel: 'linkedin' | 'gmail'): string {
  return `${contactId}:${channel}`;
}

export function MyActivityPage() {
  const activity = useActivity();
  const automationStatus = useAutomationStatus();

  const [activeTab, setActiveTab] = useState<Tab>('all');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [sentimentFilter, setSentimentFilter] = useState<SentimentFilter>('all');
  // Batch feedback #3: My Activity is an OUTREACH view — jobs where nothing
  // was ever sent (discovery-only runs) are hidden unless asked for.
  const [showNoOutreach, setShowNoOutreach] = useState(false);
  // Batch feedback #4: client-side pagination for the All Activity table.
  const [page, setPage] = useState(0);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [pinned, setPinned] = useState<ReadonlySet<string>>(new Set());

  function toggleExpanded(jobKey: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(jobKey)) next.delete(jobKey);
      else next.add(jobKey);
      return next;
    });
  }

  function togglePinned(key: string) {
    setPinned((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  // Client-side filter chain. Memoized to avoid re-filtering on every
  // keystroke that doesn't change the inputs.
  const filteredJobs = useMemo(() => {
    if (!activity.data) return [];
    const q = search.trim().toLowerCase();
    return activity.data.jobs.filter((job) => {
      // Tab-based pre-filter.
      if (activeTab === 'responses') {
        // reply is aggregated server-side from the same reply_received
        // events that drive the timeline's 'replied' tone.
        const hasReply = job.contacts.some((c) => c.reply !== null);
        if (!hasReply) return false;
      }
      // 'interviews' renders the Interview Board, which needs BOTH columns
      // (pending candidates + secured) — no pre-filter here; search/status
      // still apply.

      // Outreach-only view (batch feedback #3): a job earns its row by
      // having at least one contact the user actually selected for a
      // channel. Discovery-only runs hide behind the toggle.
      if (!showNoOutreach && activeTab === 'all') {
        const hasOutreach = job.contacts.some(
          (c) => c.selectedForGmail || c.selectedForLinkedin,
        );
        if (!hasOutreach) return false;
      }

      // Status filter (independent of tab).
      if (statusFilter !== 'all') {
        const want: RunStatus =
          statusFilter === 'success'
            ? 'COMPLETED'
            : statusFilter === 'in_progress'
              ? 'IN_PROGRESS'
              : 'FAILED';
        if (job.status !== want) return false;
      }

      // Search substring on company + role.
      if (q.length > 0) {
        const hay = `${job.company} ${job.jobTitle}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }

      return true;
    });
  }, [activity.data, search, statusFilter, activeTab, showNoOutreach]);

  // Pagination applies to the All Activity table only; Responses and the
  // Interview Board render their (shorter, pre-filtered) lists whole.
  const PAGE_SIZE = 10;
  const pageCount = Math.max(1, Math.ceil(filteredJobs.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pagedJobs = filteredJobs.slice(
    safePage * PAGE_SIZE,
    safePage * PAGE_SIZE + PAGE_SIZE,
  );

  return (
    <div className="mx-auto max-w-6xl px-6 py-8">
      <header className="mb-6 flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-xl font-semibold text-slate-900">
              Job Referral Activity
            </h1>
            {automationStatus.data?.mcpConfigured === true && (
              <AutomationChip enabled={automationStatus.data.enabled} />
            )}
          </div>
          <p className="mt-1 text-sm text-slate-500">
            Every job you've run the agent on, with the contacts you've
            reached out to. Click a row to expand its contacts.
          </p>
        </div>
        <div className="relative w-72 shrink-0">
          <Search
            className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400"
            aria-hidden="true"
          />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Company or role…"
            className="h-9 w-full rounded-md border border-slate-200 bg-white pl-8 pr-3 text-sm text-slate-800 placeholder:text-slate-400 focus:border-slate-400 focus:outline-none"
          />
        </div>
      </header>

      <TabStrip
        activeTab={activeTab}
        counts={activity.data?.tabCounts}
        onChange={setActiveTab}
      />

      <FilterRow
        statusFilter={statusFilter}
        onStatusChange={setStatusFilter}
      />

      {activity.isError && (
        <ErrorBanner message={activity.error.message} />
      )}

      {activity.isPending ? (
        <LoadingState />
      ) : filteredJobs.length === 0 ? (
        <EmptyState tab={activeTab} hasFilters={search.length > 0 || statusFilter !== 'all'} />
      ) : activeTab === 'responses' ? (
        <>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-base font-semibold text-slate-900">
              Jobs You Received Replies For
            </h2>
            <label className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
              Reply type
              <select
                value={sentimentFilter}
                onChange={(e) =>
                  setSentimentFilter(e.target.value as SentimentFilter)
                }
                className="h-8 rounded-md border border-slate-200 bg-white px-2 text-xs font-medium normal-case tracking-normal text-slate-800 focus:border-slate-400 focus:outline-none"
              >
                <option value="all">All replies</option>
                <option value="POSITIVE">Positive only</option>
                <option value="NEGATIVE">Negative only</option>
              </select>
            </label>
          </div>
          <ResponsesView jobs={filteredJobs} sentimentFilter={sentimentFilter} />
        </>
      ) : activeTab === 'interviews' ? (
        <InterviewBoard jobs={filteredJobs} />
      ) : (
        <>
          <div className="mb-3 flex items-center justify-end">
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-slate-500">
              <input
                type="checkbox"
                checked={showNoOutreach}
                onChange={(e) => {
                  setShowNoOutreach(e.target.checked);
                  setPage(0);
                }}
                className="h-3.5 w-3.5 rounded border-slate-300"
              />
              Include runs with no outreach
            </label>
          </div>
          <ActivityTable
            jobs={pagedJobs}
            startIndex={safePage * PAGE_SIZE}
            expanded={expanded}
            pinned={pinned}
            onToggleExpand={toggleExpanded}
            onTogglePin={togglePinned}
          />
          {pageCount > 1 && (
            <div className="mt-3 flex items-center justify-between text-xs text-slate-500">
              <span>
                Showing {safePage * PAGE_SIZE + 1}–
                {Math.min((safePage + 1) * PAGE_SIZE, filteredJobs.length)} of{' '}
                {filteredJobs.length} jobs
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={safePage === 0}
                  onClick={() => setPage(safePage - 1)}
                  className="rounded-md border border-slate-200 bg-white px-2.5 py-1 font-medium text-slate-700 disabled:opacity-40"
                >
                  Previous
                </button>
                <span className="px-1 tabular-nums">
                  {safePage + 1} / {pageCount}
                </span>
                <button
                  type="button"
                  disabled={safePage >= pageCount - 1}
                  onClick={() => setPage(safePage + 1)}
                  className="rounded-md border border-slate-200 bg-white px-2.5 py-1 font-medium text-slate-700 disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Small "automation: on/paused" chip (D11 § 8.8). Links nowhere — the
 *  pause/resume controls live on the Approvals page's banner. */
function AutomationChip({ enabled }: { readonly enabled: boolean }) {
  return enabled ? (
    <Badge tone="success" leading={<Zap className="h-3 w-3" aria-hidden="true" />}>
      Automation on
    </Badge>
  ) : (
    <Badge tone="warning" leading={<Pause className="h-3 w-3" aria-hidden="true" />}>
      Automation paused
    </Badge>
  );
}

// ─── tabs ───────────────────────────────────────────────────────────────────

interface TabStripProps {
  readonly activeTab: Tab;
  readonly counts: { allActivity: number; responses: number; interviews: number } | undefined;
  readonly onChange: (tab: Tab) => void;
}

function TabStrip({ activeTab, counts, onChange }: TabStripProps) {
  const items: ReadonlyArray<{ id: Tab; label: string; count: number }> = [
    { id: 'all', label: 'All Activity', count: counts?.allActivity ?? 0 },
    { id: 'responses', label: 'Responses', count: counts?.responses ?? 0 },
    { id: 'interviews', label: 'Interviews', count: counts?.interviews ?? 0 },
  ];
  return (
    <div className="mb-5 flex gap-1 border-b border-slate-200" role="tablist">
      {items.map((item) => {
        const active = item.id === activeTab;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(item.id)}
            className={
              '-mb-px flex items-center gap-2 border-b-2 px-3 py-2 text-sm font-medium transition-colors ' +
              (active
                ? 'border-slate-900 text-slate-900'
                : 'border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-700')
            }
          >
            {item.label}
            <span
              className={
                'inline-flex min-w-5 items-center justify-center rounded-full px-1.5 text-xs ' +
                (active
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-100 text-slate-600')
              }
            >
              {item.count}
            </span>
          </button>
        );
      })}
    </div>
  );
}

// ─── filters ────────────────────────────────────────────────────────────────

interface FilterRowProps {
  readonly statusFilter: StatusFilter;
  readonly onStatusChange: (f: StatusFilter) => void;
}

function FilterRow({ statusFilter, onStatusChange }: FilterRowProps) {
  // Date-range filter is scoped out of v1 (brief § v1 scope cut). Keeping
  // the Run By dropdown as a disabled-looking read-only field matches
  // Happy's layout density without actually filtering on anything (v1 is
  // always Manual per D7).
  return (
    <div className="mb-4 grid grid-cols-1 gap-3 rounded-lg border border-slate-200 bg-white p-3 sm:grid-cols-3">
      <FilterField label="Run by">
        <select
          disabled
          value="all"
          className="h-8 w-full cursor-not-allowed rounded-md border border-slate-200 bg-slate-50 px-2 text-sm text-slate-500"
        >
          <option value="all">All runs</option>
        </select>
      </FilterField>
      <FilterField label="Referral Status">
        <select
          value={statusFilter}
          onChange={(e) => onStatusChange(e.target.value as StatusFilter)}
          className="h-8 w-full rounded-md border border-slate-200 bg-white px-2 text-sm text-slate-800 focus:border-slate-400 focus:outline-none"
        >
          <option value="all">All</option>
          <option value="success">Success</option>
          <option value="in_progress">In progress</option>
          <option value="failed">Failed</option>
        </select>
      </FilterField>
      <FilterField label="Last Activity">
        <div className="flex h-8 items-center rounded-md border border-dashed border-slate-200 bg-slate-50 px-2 text-xs text-slate-400">
          Date range filter — coming in Phase 6
        </div>
      </FilterField>
    </div>
  );
}

function FilterField({
  label,
  children,
}: {
  readonly label: string;
  readonly children: React.ReactNode;
}) {
  return (
    <label className="block">
      <div className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-500">
        {label}
      </div>
      {children}
    </label>
  );
}

// ─── table ──────────────────────────────────────────────────────────────────

interface ActivityTableProps {
  readonly jobs: readonly ActivityJob[];
  /** Global index of the first row (pagination keeps numbering stable). */
  readonly startIndex: number;
  readonly expanded: ReadonlySet<string>;
  readonly pinned: ReadonlySet<string>;
  readonly onToggleExpand: (jobKey: string) => void;
  readonly onTogglePin: (key: string) => void;
}

function ActivityTable({
  jobs,
  startIndex,
  expanded,
  pinned,
  onToggleExpand,
  onTogglePin,
}: ActivityTableProps) {
  return (
    <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
      <div className="grid grid-cols-[48px_80px_1fr_1fr_140px_140px] border-b border-slate-100 bg-slate-50 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
        <div>No.</div>
        <div>Run By</div>
        <div>Company</div>
        <div>Role</div>
        <div
          title="Status of the agent RUN (discovery + dispatch). COMPLETED = the run finished its work; it says nothing about whether anyone replied — that's what Responses is for."
          className="cursor-help underline decoration-dotted underline-offset-2"
        >
          Status
        </div>
        <div className="text-right">Last Activity</div>
      </div>
      <ul>
        {jobs.map((job, index) => {
          const isExpanded = expanded.has(job.jobKey);
          // Batch feedback #2: the expanded list shows the people you
          // actually reached out to; discovered-but-unselected contacts
          // collapse into a one-line count.
          const contacted = job.contacts.filter(
            (c) => c.selectedForGmail || c.selectedForLinkedin,
          );
          const uncontactedCount = job.contacts.length - contacted.length;
          return (
            <li key={job.jobKey} className="border-b border-slate-100 last:border-b-0">
              <JobRow
                number={startIndex + index + 1}
                job={job}
                isExpanded={isExpanded}
                onToggleExpand={() => onToggleExpand(job.jobKey)}
              />
              {isExpanded && (
                <ul className="bg-slate-50/60">
                  {contacted.length === 0 ? (
                    <li className="px-6 py-4 text-xs text-slate-500">
                      No outreach for this job —{' '}
                      {job.contacts.length === 0
                        ? 'no contacts recorded.'
                        : `${job.contacts.length} contact${job.contacts.length === 1 ? ' was' : 's were'} discovered but none selected.`}
                    </li>
                  ) : (
                    contacted.map((contact, i) => (
                      <ContactRowAndPins
                        key={contact.contactId}
                        number={i + 1}
                        contact={contact}
                        pinned={pinned}
                        onTogglePin={onTogglePin}
                      />
                    ))
                  )}
                  {contacted.length > 0 && uncontactedCount > 0 && (
                    <li className="border-t border-slate-100 px-6 py-2 text-[11px] text-slate-400">
                      +{uncontactedCount} more{' '}
                      {uncontactedCount === 1 ? 'contact was' : 'contacts were'}{' '}
                      discovered but not selected for outreach.
                    </li>
                  )}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ─── job row ────────────────────────────────────────────────────────────────

interface JobRowProps {
  readonly number: number;
  readonly job: ActivityJob;
  readonly isExpanded: boolean;
  readonly onToggleExpand: () => void;
}

function JobRow({ number, job, isExpanded, onToggleExpand }: JobRowProps) {
  return (
    <div
      className="grid cursor-pointer grid-cols-[48px_80px_1fr_1fr_140px_140px] items-center px-4 py-3 transition-colors hover:bg-slate-50"
      onClick={onToggleExpand}
    >
      <div className="text-sm text-slate-500">{number}</div>
      <RunByPill />
      <div className="flex min-w-0 items-center gap-2">
        {isExpanded ? (
          <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
        ) : (
          <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
        )}
        <CompanyAvatar name={job.company} />
        <span className="truncate text-sm font-medium text-slate-800">
          {job.company}
        </span>
        <span
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10px] font-medium text-slate-500"
          title={`${job.contacts.length} contact${job.contacts.length === 1 ? '' : 's'}`}
        >
          <Users className="h-3 w-3" aria-hidden="true" />
          {job.contacts.length}
        </span>
      </div>
      <div className="flex min-w-0 items-center gap-1">
        <a
          href={job.jobUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="inline-flex min-w-0 items-center gap-1 truncate text-sm font-medium text-slate-700 underline-offset-2 hover:text-slate-900 hover:underline"
        >
          <span className="truncate">{job.jobTitle}</span>
          <ExternalLink className="h-3 w-3 shrink-0 text-slate-400" aria-hidden="true" />
        </a>
      </div>
      <div>
        <RunStatusBadge status={job.status} />
      </div>
      <div className="text-right text-xs leading-tight text-slate-500">
        <LastActivityCell at={job.lastActivity} />
      </div>
    </div>
  );
}

// ─── Interview Board (Phase 6.2, Happy-parity layout) ───────────────────────

/**
 * Two-column board, mirroring Happy Agent's Interviews tab:
 *   Pending            — jobs where a real person replied but you haven't
 *                        confirmed an interview yet ("Did you secure an
 *                        interview?" → Yes, I Did).
 *   Interviews Secured — confirmed ones (with an Undo for misclicks).
 * Marking targets the job's latest run via PATCH /api/activity/:runId.
 */
function InterviewBoard({ jobs }: { readonly jobs: readonly ActivityJob[] }) {
  const pending = jobs.filter(
    (j) => !j.markedAsInterview && j.contacts.some((c) => c.reply !== null),
  );
  const secured = jobs.filter((j) => j.markedAsInterview);

  return (
    <div>
      <div className="mb-4">
        <h2 className="text-base font-semibold text-slate-900">
          Interview Board
        </h2>
        <p className="mt-0.5 text-xs text-slate-500">
          The agent reached real people inside these companies for you. Which
          ones turned into interviews?
        </p>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <BoardColumn
          dotClass="bg-sky-500"
          title="Pending"
          count={pending.length}
          empty="No candidates yet. A job lands here once someone replies to your outreach."
        >
          {pending.map((job) => (
            <PendingInterviewCard key={job.jobKey} job={job} />
          ))}
        </BoardColumn>
        <BoardColumn
          dotClass="bg-emerald-500"
          title="Interviews Secured"
          count={secured.length}
          empty="None yet. When you confirm an interview from the Pending column, it lands here."
        >
          {secured.map((job) => (
            <SecuredInterviewCard key={job.jobKey} job={job} />
          ))}
        </BoardColumn>
      </div>
    </div>
  );
}

function BoardColumn({
  dotClass,
  title,
  count,
  empty,
  children,
}: {
  readonly dotClass: string;
  readonly title: string;
  readonly count: number;
  readonly empty: string;
  readonly children: React.ReactNode;
}) {
  return (
    <section className="rounded-lg border border-slate-200 bg-white p-4">
      <header className="mb-3 flex items-center gap-2">
        <span className={`h-2 w-2 rounded-full ${dotClass}`} aria-hidden="true" />
        <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
        <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-slate-100 px-1.5 text-xs font-medium text-slate-600">
          {count}
        </span>
      </header>
      {count === 0 ? (
        <div className="rounded-md border border-dashed border-slate-200 bg-slate-50/50 px-4 py-6 text-center text-xs text-slate-500">
          {empty}
        </div>
      ) : (
        <ul className="space-y-3">{children}</ul>
      )}
    </section>
  );
}

function PendingInterviewCard({ job }: { readonly job: ActivityJob }) {
  const markInterview = useMarkInterview();
  const runId = job.runIds[0];
  if (runId === undefined) return null;

  return (
    <li className="rounded-lg border border-slate-200 p-3.5 shadow-sm">
      <div className="mb-2 flex items-center gap-1.5 text-[11px] text-slate-400">
        <Clock3 className="h-3 w-3" aria-hidden="true" />
        Agent ran: {formatShortDate(job.lastActivity)}
      </div>
      <div className="flex items-center gap-2.5">
        <CompanyAvatar name={job.company} />
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold text-slate-900">
            {job.company}
          </div>
          <div className="truncate text-xs text-slate-500">{job.jobTitle}</div>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
        <span className="text-xs text-slate-600">
          Did you secure an interview?
        </span>
        <button
          type="button"
          disabled={markInterview.isPending}
          onClick={() =>
            markInterview.mutate({ runId, markedAsInterview: true })
          }
          className="inline-flex items-center gap-1.5 rounded-full bg-emerald-200/80 px-4 py-1.5 text-xs font-bold text-emerald-900 transition-colors hover:bg-emerald-300 disabled:opacity-60"
        >
          {markInterview.isPending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : null}
          Yes, I Did
        </button>
      </div>
    </li>
  );
}

function SecuredInterviewCard({ job }: { readonly job: ActivityJob }) {
  const markInterview = useMarkInterview();
  const runId = job.runIds[0];
  if (runId === undefined) return null;

  return (
    <li className="rounded-lg border border-emerald-200 bg-emerald-50/40 p-3.5">
      <div className="flex items-center gap-2.5">
        <CompanyAvatar name={job.company} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-slate-900">
            {job.company}
          </div>
          <div className="truncate text-xs text-slate-500">{job.jobTitle}</div>
        </div>
        <Badge tone="success">Interview</Badge>
      </div>
      <div className="mt-2 text-right">
        <button
          type="button"
          disabled={markInterview.isPending}
          onClick={() =>
            markInterview.mutate({ runId, markedAsInterview: false })
          }
          className="text-[11px] text-slate-400 underline-offset-2 hover:text-slate-600 hover:underline"
        >
          Undo — not an interview
        </button>
      </div>
    </li>
  );
}

function RunByPill() {
  // v1 is always Manual (D7 — no auto-run yet). The pill still ships to
  // match Happy Agent's visual density.
  return (
    <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-700">
      <User className="h-3 w-3" aria-hidden="true" />
      You
    </span>
  );
}

function RunStatusBadge({ status }: { readonly status: RunStatus }) {
  const dot = <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />;
  if (status === 'COMPLETED') {
    return <Badge tone="success" leading={dot}>COMPLETED</Badge>;
  }
  if (status === 'IN_PROGRESS') {
    return <Badge tone="warning" leading={dot}>IN PROGRESS</Badge>;
  }
  return <Badge tone="danger" leading={dot}>FAILED</Badge>;
}

function LastActivityCell({ at }: { readonly at: string }) {
  const d = new Date(at);
  // "30 Sept 2026" / "at 7:52 PM" — matches Happy's two-line layout.
  const date = d.toLocaleDateString(undefined, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
  const time = d.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
  return (
    <>
      <div className="text-sm text-slate-700">{date}</div>
      <div className="text-xs text-slate-400">at {time}</div>
    </>
  );
}

// ─── contact row (expanded under a job) ────────────────────────────────────

interface ContactRowAndPinsProps {
  readonly number: number;
  readonly contact: ActivityContact;
  readonly pinned: ReadonlySet<string>;
  readonly onTogglePin: (key: string) => void;
}

function ContactRowAndPins({
  number,
  contact,
  pinned,
  onTogglePin,
}: ContactRowAndPinsProps) {
  const emailKey = pinKey(contact.contactId, 'gmail');
  const linkedinKey = pinKey(contact.contactId, 'linkedin');
  const emailPinned = pinned.has(emailKey);
  const linkedinPinned = pinned.has(linkedinKey);

  return (
    <li className="border-t border-slate-100 first:border-t-0 px-6 py-3">
      <div className="flex items-start gap-4">
        <div className="w-6 text-right text-xs font-medium text-slate-400 tabular-nums">
          {String(number).padStart(2, '0')}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-slate-900">
            {contact.name}
          </div>
          {contact.title && (
            <div className="truncate text-xs text-slate-500">{contact.title}</div>
          )}
        </div>
        <ContactChannels
          contact={contact}
          pinnedKeys={pinned}
          onTogglePin={onTogglePin}
        />
      </div>

      {/* Pinned panels live inline below the row. Both can be present
          simultaneously — Email first (matches Happy's visual rank). */}
      {emailPinned && (
        <PinnedMessagePanel
          channel="gmail"
          timeline={contact.timeline.gmail}
          body={null /* Phase 4.4 — Gmail body not stored today */}
          linkedinUrl={null}
          onUnpin={() => onTogglePin(emailKey)}
        />
      )}
      {linkedinPinned && (
        <PinnedMessagePanel
          channel="linkedin"
          timeline={contact.timeline.linkedin}
          body={contact.linkedinDmDraft}
          linkedinUrl={contact.linkedinUrl}
          onUnpin={() => onTogglePin(linkedinKey)}
        />
      )}
    </li>
  );
}

// ─── channel pills (email + linkedin) ──────────────────────────────────────

interface ContactChannelsProps {
  readonly contact: ActivityContact;
  readonly pinnedKeys: ReadonlySet<string>;
  readonly onTogglePin: (key: string) => void;
}

function ContactChannels({
  contact,
  pinnedKeys,
  onTogglePin,
}: ContactChannelsProps) {
  // Only render pills for channels the contact was actually selected for
  // in SOME run (server unions the flag across the dedupe bucket). If
  // neither channel was ever selected, show a quieter "Not contacted"
  // instead of empty space — makes discovery-only rows legible.
  if (!contact.selectedForGmail && !contact.selectedForLinkedin) {
    return (
      <div className="shrink-0 text-xs italic text-slate-400">
        Not contacted
      </div>
    );
  }
  return (
    <div className="flex shrink-0 items-center gap-2">
      <span className="text-xs text-slate-400">Contacted Via:</span>
      {contact.selectedForGmail && (
        <MessageViewerPill
          channel="gmail"
          timeline={contact.timeline.gmail}
          body={null /* Phase 4.4 */}
          linkedinUrl={null}
          isPinned={pinnedKeys.has(pinKey(contact.contactId, 'gmail'))}
          onTogglePin={() => onTogglePin(pinKey(contact.contactId, 'gmail'))}
          renderPill={({ isOpen, onClick }) => (
            <EmailPill
              email={contact.email}
              verified={contact.emailVerified}
              isActive={isOpen || pinnedKeys.has(pinKey(contact.contactId, 'gmail'))}
              onClick={onClick}
            />
          )}
        />
      )}
      {contact.selectedForLinkedin && (
        <MessageViewerPill
          channel="linkedin"
          timeline={contact.timeline.linkedin}
          body={contact.linkedinDmDraft}
          linkedinUrl={contact.linkedinUrl}
          isPinned={pinnedKeys.has(pinKey(contact.contactId, 'linkedin'))}
          onTogglePin={() => onTogglePin(pinKey(contact.contactId, 'linkedin'))}
          renderPill={({ isOpen, onClick }) => (
            <LinkedinPill
              status={contact.linkedinStatus}
              isActive={isOpen || pinnedKeys.has(pinKey(contact.contactId, 'linkedin'))}
              onClick={onClick}
            />
          )}
        />
      )}
    </div>
  );
}

function EmailPill({
  email,
  verified,
  isActive,
  onClick,
}: {
  readonly email: string | null;
  readonly verified: boolean;
  readonly isActive: boolean;
  readonly onClick: () => void;
}) {
  // "No email" means the finder couldn't resolve one; still render the
  // pill so the user can see the dead end + popover timeline (which will
  // be empty) rather than hiding what we tried. Verified addresses get
  // Happy's green check; found-but-unverified an amber clock.
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ' +
        (isActive
          ? 'border-slate-400 bg-slate-100 text-slate-900'
          : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-slate-300')
      }
    >
      <Mail className="h-3 w-3 text-slate-400" aria-hidden="true" />
      <span className="max-w-[200px] truncate">{email ?? 'No email'}</span>
      {verified ? (
        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
      ) : email ? (
        <Clock3 className="h-3.5 w-3.5 text-amber-500" aria-hidden="true" />
      ) : null}
    </button>
  );
}

function LinkedinPill({
  status,
  isActive,
  onClick,
}: {
  readonly status: LinkedinStatus;
  readonly isActive: boolean;
  readonly onClick: () => void;
}) {
  // Done states (sent/replied) get Happy's green check; in-flight states an
  // amber clock; the dot map still colors terminal/negative states.
  const done =
    status === 'DM_SENT' || status === 'REPLIED' || status === 'CONNECTED';
  const dotClass = LINKEDIN_DOT_BY_STATUS[status];
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold transition-colors ' +
        (isActive
          ? 'border-sky-400 bg-sky-100 text-sky-900'
          : 'border-sky-200 bg-sky-50 text-sky-800 hover:border-sky-300')
      }
    >
      <Linkedin className="h-3 w-3" aria-hidden="true" />
      <span>LinkedIn</span>
      {done ? (
        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
      ) : status === 'DECLINED' || status === 'SKIPPED' ? (
        <span
          className={`inline-block h-2 w-2 rounded-full ring-2 ${dotClass}`}
          aria-hidden="true"
        />
      ) : (
        <Clock3 className="h-3.5 w-3.5 text-amber-500" aria-hidden="true" />
      )}
    </button>
  );
}

const LINKEDIN_DOT_BY_STATUS: Record<LinkedinStatus, string> = {
  PENDING: 'bg-slate-300 ring-slate-200',
  CONNECT_DRAFTED: 'bg-amber-500 ring-amber-200',
  CONNECT_SENT: 'bg-amber-500 ring-amber-200',
  CONNECTED: 'bg-amber-500 ring-amber-200',
  DM_DRAFTED: 'bg-amber-500 ring-amber-200',
  DM_APPROVED: 'bg-amber-500 ring-amber-200',
  DM_SENT: 'bg-emerald-500 ring-emerald-200',
  REPLIED: 'bg-emerald-500 ring-emerald-200',
  DECLINED: 'bg-rose-500 ring-rose-200',
  SKIPPED: 'bg-slate-400 ring-slate-200',
};

// ─── Responses tab (D11 § 8.8 — my-activity-brief.md "Responses tab") ───────

/**
 * Job-grouped reply cards, mirroring Happy Agent's Responses tab: each job
 * header carries positive/negative count pills; under it, one card per
 * replied contact with a sentiment badge, intent chip, "N messages · Last
 * reply" meta, the latest reply snippet, and an expandable full thread
 * (rendered from the conversation snapshot the MCP poller stored on the
 * reply event). Sentiment/intent come from Gemini classification (Phase 6);
 * until that ships, unclassified replies show a neutral badge.
 */
/** Deterministic initial-avatar for a company (Happy shows logo squares;
 *  we don't store logos, so a colored initial stands in). */
const AVATAR_PALETTE = [
  'bg-orange-500',
  'bg-sky-600',
  'bg-violet-600',
  'bg-emerald-600',
  'bg-rose-500',
  'bg-amber-500',
  'bg-slate-700',
] as const;

export function CompanyAvatar({ name }: { readonly name: string }) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0;
  const color = AVATAR_PALETTE[Math.abs(hash) % AVATAR_PALETTE.length];
  return (
    <span
      aria-hidden="true"
      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-sm font-bold text-white ${color}`}
    >
      {name.trim().charAt(0).toUpperCase() || '?'}
    </span>
  );
}

function ResponsesView({
  jobs,
  sentimentFilter,
}: {
  readonly jobs: readonly ActivityJob[];
  readonly sentimentFilter: SentimentFilter;
}) {
  const visible = jobs
    .map((job) => ({
      job,
      replied: job.contacts.filter(
        (c) =>
          c.reply !== null &&
          (sentimentFilter === 'all' || c.sentiment === sentimentFilter),
      ),
    }))
    .filter((v) => v.replied.length > 0);

  if (visible.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-slate-200 bg-white px-6 py-10 text-center text-sm text-slate-500">
        No {sentimentFilter === 'all' ? '' : sentimentFilter.toLowerCase() + ' '}
        replies match. Replies without a sentiment yet show under "All replies".
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
      <div className="hidden border-b border-slate-100 bg-slate-50 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-slate-500 sm:grid sm:grid-cols-[1fr_170px_110px_160px] sm:gap-3">
        <div>Job details</div>
        <div>Reply type</div>
        <div>Last activity</div>
        <div>Action</div>
      </div>
      <ul>
        {visible.map(({ job, replied }) => (
          <li key={job.jobKey} className="border-b border-slate-100 last:border-b-0">
            <ResponseJobRow job={job} replied={replied} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** One job row in the Responses table + its expandable recruiter replies. */
function ResponseJobRow({
  job,
  replied,
}: {
  readonly job: ActivityJob;
  readonly replied: readonly ActivityContact[];
}) {
  const [open, setOpen] = useState(false);
  const positive = replied.filter((c) => c.sentiment === 'POSITIVE').length;
  const negative = replied.filter((c) => c.sentiment === 'NEGATIVE').length;
  const lastReplyAt = replied
    .map((c) => c.reply?.lastAt ?? '')
    .reduce((a, b) => (a > b ? a : b), '');

  return (
    <div
      className={
        positive > 0
          ? 'border-l-4 border-l-emerald-400 bg-emerald-50/30'
          : 'border-l-4 border-l-transparent'
      }
    >
      <div className="grid grid-cols-1 items-center gap-3 px-4 py-3 sm:grid-cols-[1fr_170px_110px_160px]">
        <div className="flex min-w-0 items-center gap-3">
          <CompanyAvatar name={job.company} />
          <div className="min-w-0">
            <a
              href={job.jobUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="block truncate text-sm font-semibold text-slate-900 underline underline-offset-2 hover:text-slate-700"
            >
              {job.jobTitle}
            </a>
            <div className="truncate text-xs text-slate-500">
              {job.company}
              <span className="mx-1 text-slate-300">•</span>
              Last run {formatShortDate(job.lastActivity)}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {positive > 0 && <Badge tone="success">{positive} positive</Badge>}
          {negative > 0 && <Badge tone="danger">{negative} negative</Badge>}
          {positive === 0 && negative === 0 && (
            <Badge tone="neutral">
              {replied.length} {replied.length === 1 ? 'reply' : 'replies'}
            </Badge>
          )}
        </div>
        <div className="text-xs text-slate-600">
          {lastReplyAt ? formatShortDate(lastReplyAt) : '—'}
        </div>
        <div>
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className={
              'inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ' +
              (open
                ? 'border-slate-900 bg-slate-900 text-white'
                : 'border-slate-300 bg-white text-slate-800 hover:border-slate-400')
            }
          >
            {open ? 'Hide replies' : 'View replies'}
            <span
              className={
                'inline-flex min-w-5 items-center justify-center rounded-full px-1 text-[11px] ' +
                (open ? 'bg-white/20' : 'bg-slate-100 text-slate-600')
              }
            >
              {replied.length}
            </span>
            {open ? (
              <ChevronDown className="h-3 w-3" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-3 w-3" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {open && (
        <div className="px-4 pb-4 sm:pl-[60px]">
          <div className="mb-2 text-xs font-semibold text-slate-700">
            {replied.length}{' '}
            {replied.length === 1 ? 'recruiter replied' : 'recruiters replied'}
          </div>
          <ul className="space-y-3">
            {replied.map((contact) => (
              <li key={contact.contactId}>
                <ReplyCard contact={contact} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function formatShortDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

/**
 * Thread-watch pill + toggle (Dec 25 2026). Shows whether the agent keeps
 * re-reading this conversation and why; the button flips it manually (the
 * latest manual choice beats the auto rules in both directions).
 */
function ThreadWatchPill({ contact }: { readonly contact: ActivityContact }) {
  const setWatch = useSetThreadWatch();
  const watch = contact.threadWatch;
  if (!watch) return null;

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <span
        className={
          'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ' +
          (watch.watched
            ? 'bg-emerald-100 text-emerald-800'
            : 'bg-slate-100 text-slate-500')
        }
        title={`${watch.reason} (${watch.mode})`}
      >
        {watch.watched ? '👁 Watching thread' : 'Not watching'}
        <span className="font-medium normal-case tracking-normal">
          · {watch.reason}
        </span>
      </span>
      <button
        type="button"
        disabled={setWatch.isPending}
        onClick={() =>
          setWatch.mutate({ contactId: contact.contactId, on: !watch.watched })
        }
        className="text-[11px] font-semibold text-sky-700 underline-offset-2 hover:underline disabled:opacity-50"
        title={
          watch.watched
            ? 'Stop re-reading this conversation for new messages.'
            : 'Resume re-reading this conversation for new messages.'
        }
      >
        {setWatch.isPending
          ? 'Saving…'
          : watch.watched
            ? 'Stop watching'
            : 'Watch again'}
      </button>
    </div>
  );
}

/**
 * One recruiter's reply card, Happy-style: channel avatar, name + sentiment
 * pill, contact links, REPLY INTENT chip, "N messages · Last reply", and
 * the expandable thread box.
 */
function ReplyCard({ contact }: { readonly contact: ActivityContact }) {
  const [threadOpen, setThreadOpen] = useState(false);
  const reply = contact.reply;
  if (!reply) return null;

  const viaLinkedin = reply.threadId !== null;
  const hasThread = Boolean(reply.threadSnapshot || reply.lastSnippet);

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3.5 shadow-sm">
      <div className="flex flex-wrap items-start gap-3">
        <span
          aria-hidden="true"
          className={
            'flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-white ' +
            (viaLinkedin ? 'bg-sky-600' : 'bg-rose-500')
          }
        >
          {viaLinkedin ? (
            <Linkedin className="h-4 w-4" />
          ) : (
            <Mail className="h-4 w-4" />
          )}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-slate-900">
              {contact.name}
            </span>
            <SentimentBadge sentiment={contact.sentiment} />
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600">
            {contact.email && (
              <span className="inline-flex items-center gap-1">
                <Mail className="h-3 w-3 text-slate-400" aria-hidden="true" />
                {contact.email}
              </span>
            )}
            {contact.linkedinUrl && (
              <a
                href={contact.linkedinUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 underline-offset-2 hover:text-slate-900 hover:underline"
              >
                <Linkedin className="h-3 w-3 text-slate-400" aria-hidden="true" />
                LinkedIn profile
              </a>
            )}
          </div>

          {contact.intentLabel && (
            <div className="mt-2 inline-flex items-center gap-2 rounded-md bg-slate-100 px-2 py-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                Reply intent
              </span>
              <span className="text-xs font-semibold text-slate-800">
                {contact.intentLabel}
              </span>
            </div>
          )}

          <div className="mt-1.5 text-xs text-slate-400">
            {reply.count} {reply.count === 1 ? 'message' : 'messages'} · Last
            reply {formatShortDate(reply.lastAt)}
          </div>

          <ThreadWatchPill contact={contact} />
        </div>

        {hasThread && (
          <button
            type="button"
            aria-expanded={threadOpen}
            onClick={() => setThreadOpen((v) => !v)}
            className={
              'inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ' +
              (threadOpen
                ? 'border-slate-900 bg-slate-900 text-white'
                : 'border-slate-300 bg-white text-slate-800 hover:border-slate-400')
            }
          >
            {threadOpen ? 'Hide thread' : 'View thread'}
            {threadOpen ? (
              <ChevronDown className="h-3 w-3" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-3 w-3" aria-hidden="true" />
            )}
          </button>
        )}
      </div>

      {threadOpen && hasThread && (
        <div className="mt-3 rounded-md border border-slate-200 border-l-4 border-l-emerald-400 bg-slate-50/60 p-3">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <span
              className={
                'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white ' +
                (viaLinkedin ? 'bg-sky-600' : 'bg-rose-500')
              }
            >
              {viaLinkedin ? (
                <Linkedin className="h-2.5 w-2.5" aria-hidden="true" />
              ) : (
                <Mail className="h-2.5 w-2.5" aria-hidden="true" />
              )}
              {viaLinkedin ? 'LinkedIn' : 'Email'}
            </span>
            {contact.intentLabel && (
              <span className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] text-slate-600">
                {contact.intentLabel}
              </span>
            )}
            <span className="ml-auto">
              <SentimentBadge sentiment={contact.sentiment} />
            </span>
          </div>

          {reply.messages && reply.messages.length > 0 ? (
            <div className="max-h-96 space-y-2 overflow-y-auto">
              {reply.messages.map((m, i) => (
                <div
                  key={i}
                  className={
                    'rounded-md p-2.5 ' +
                    (m.sender === 'you'
                      ? 'bg-slate-200/70'
                      : 'border border-slate-200 bg-white')
                  }
                >
                  <div className="mb-1 flex items-baseline justify-between gap-3">
                    <span className="text-[11px] font-semibold text-slate-500">
                      {m.sender === 'you' ? 'You' : m.senderName}
                    </span>
                    {m.at && (
                      <span className="shrink-0 text-[11px] text-slate-400">
                        {m.at}
                      </span>
                    )}
                  </div>
                  <div className="whitespace-pre-wrap text-xs leading-relaxed text-slate-700">
                    {m.body}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <pre className="max-h-80 overflow-y-auto whitespace-pre-wrap font-sans text-xs leading-relaxed text-slate-700">
              {reply.threadSnapshot ?? `“${reply.lastSnippet}”`}
            </pre>
          )}

          {reply.threadId && (
            <ReplyComposer
              contactId={contact.contactId}
              contactName={contact.name}
            />
          )}

          {reply.threadId && (
            <a
              href={`https://www.linkedin.com/messaging/thread/${encodeURIComponent(reply.threadId)}/`}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 underline-offset-2 hover:text-slate-800 hover:underline"
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
              View thread on LinkedIn
            </a>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Phase 9 assisted reply (Dec 25 2026): one box, one button. You write the
 * exact message; the agent delivers it into this thread — nothing else is
 * added or changed. Kept deliberately minimal (her UX rule: simple, no
 * clutter, intent obvious).
 */
function ReplyComposer({
  contactId,
  contactName,
}: {
  readonly contactId: number;
  readonly contactName: string;
}) {
  const sendReply = useSendReply();
  const suggest = useSuggestReply();
  const [text, setText] = useState('');

  return (
    <div className="mt-3 border-t border-slate-200 pt-3">
      <textarea
        className="w-full resize-y rounded-md border border-slate-300 bg-white p-2.5 text-xs leading-relaxed text-slate-800 placeholder:text-slate-400 focus:border-sky-500 focus:outline-none"
        rows={2}
        placeholder={`Reply to ${contactName}…`}
        value={text}
        onChange={(e) => setText(e.target.value)}
        aria-label={`Reply to ${contactName}`}
      />
      <div className="mt-1.5 flex items-center gap-2">
        <button
          type="button"
          disabled={sendReply.isPending || !text.trim()}
          onClick={() =>
            sendReply.mutate(
              { contactId, text: text.trim() },
              { onSuccess: () => setText('') },
            )
          }
          className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
        >
          {sendReply.isPending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Send className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          {sendReply.isPending ? 'Sending…' : 'Send reply'}
        </button>
        <button
          type="button"
          disabled={suggest.isPending || sendReply.isPending}
          onClick={() =>
            suggest.mutate(
              { contactId },
              { onSuccess: (r) => setText(r.suggestion) },
            )
          }
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          title="Draft a reply from this conversation — it fills the box for you to edit; nothing is sent."
        >
          {suggest.isPending ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Zap className="h-3.5 w-3.5 text-amber-500" aria-hidden="true" />
          )}
          {suggest.isPending ? 'Drafting…' : 'Suggest'}
        </button>
        <span className="text-[11px] text-slate-400">
          Sends into this LinkedIn thread exactly as written.
        </span>
      </div>
      {sendReply.isError && (
        <div className="mt-1.5 rounded border border-red-200 bg-red-50 px-2 py-1 text-[11px] text-red-800">
          Send failed: {sendReply.error.message}
        </div>
      )}
      {suggest.isError && (
        <div className="mt-1.5 text-[11px] text-slate-500">
          Couldn&apos;t draft a suggestion right now — write it yourself or try
          again.
        </div>
      )}
      {sendReply.isSuccess && !sendReply.isPending && (
        <div className="mt-1.5 text-[11px] font-medium text-emerald-700">
          ✓ Sent — it will appear in the thread above in a moment.
        </div>
      )}
    </div>
  );
}

function SentimentBadge({
  sentiment,
}: {
  readonly sentiment: 'POSITIVE' | 'NEGATIVE' | null;
}) {
  if (sentiment === 'POSITIVE') return <Badge tone="success">POSITIVE</Badge>;
  if (sentiment === 'NEGATIVE') return <Badge tone="danger">NEGATIVE</Badge>;
  // Classification (Phase 6) hasn't run — stay honest, not optimistic.
  return <Badge tone="neutral">UNCLASSIFIED</Badge>;
}

// ─── placeholder / empty / error states ────────────────────────────────────

function LoadingState() {
  return (
    <div className="flex items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-6 py-10 text-sm text-slate-500">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      Loading activity…
    </div>
  );
}

function EmptyState({
  tab,
  hasFilters,
}: {
  readonly tab: Tab;
  readonly hasFilters: boolean;
}) {
  let title: string;
  let hint: string;
  if (hasFilters) {
    title = 'No results';
    hint = 'Nothing matches the current search + status filters. Clear them to see more.';
  } else if (tab === 'responses') {
    title = 'No responses yet';
    hint = 'When someone replies to an outreach, their job shows up here.';
  } else if (tab === 'interviews') {
    title = 'Nothing on the Interview Board yet';
    hint = 'Once someone replies to your outreach, their job appears in the Pending column — confirm "Yes, I Did" when it turns into an interview.';
  } else {
    title = 'No activity yet';
    hint = 'Alt+H on a Happy Agent job → Run Agent → Send. Jobs appear here as soon as they land.';
  }
  return (
    <div className="rounded-lg border border-dashed border-slate-200 bg-white px-6 py-12 text-center">
      <Users className="mx-auto h-8 w-8 text-slate-300" aria-hidden="true" />
      <div className="mt-3 text-sm font-medium text-slate-700">{title}</div>
      <p className="mx-auto mt-1 max-w-md text-xs text-slate-500">{hint}</p>
    </div>
  );
}

function ErrorBanner({ message }: { readonly message: string }) {
  return (
    <div className="mb-4 flex items-start gap-3 rounded-lg border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div>Couldn't load activity. {message}</div>
    </div>
  );
}
