import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { z } from 'zod';
import { apiFetch } from './client.js';

/**
 * LinkedIn Queue hooks — the data layer behind `/linkedin-queue` page.
 *
 * The server owns all state transitions (D3 — events are the source of
 * truth). This file is purely a React Query wrapper over two endpoints:
 *
 *   GET  /api/linkedin-queue           → both tabs' data
 *   POST /api/linkedin-queue/mark-sent → advance one contact's status
 *
 * Zod narrows the server payload before anything else touches it so the
 * UI never sees a string where it expected a number, etc.
 */

// ─── schemas ────────────────────────────────────────────────────────────────

const ConnectItemSchema = z.object({
  contactId: z.number(),
  name: z.string(),
  title: z.string().nullable(),
  linkedinUrl: z.string(),
  runId: z.number(),
  companyName: z.string(),
  jobTitle: z.string(),
  // Failure-visibility (Dec 19 2026): failed automation attempts at this
  // stage in the last 48h. ≥2 → loud "stuck" badge on the card.
  stuckCount: z.number().optional(),
  lastFailureReason: z.string().optional(),
  lastFailureAt: z.string().optional(),
});

const DmItemSchema = ConnectItemSchema.extend({
  draft: z.string(),
  // Employer verification verdict at draft time (Dec 19 2026). Absent on
  // drafts older than the feature.
  employerCheck: z.enum(['verified', 'unverifiable', 'override']).optional(),
  profileCompany: z.string().optional(),
});

// A CONNECTED contact whose DM draft was blocked: LinkedIn's experience
// section names a different current employer than the job's company.
const NeedsReviewItemSchema = ConnectItemSchema.extend({
  profileCompany: z.string(),
  allCurrent: z.array(z.string()).default([]),
});

const FollowupItemSchema = ConnectItemSchema.extend({
  draft: z.string(),
  dueAt: z.string().nullable(),
  // Rounds (Dec 25 2026): "Follow-up 1 of 2". Defaults keep an older
  // server payload parseable.
  round: z.number().default(1),
  maxRounds: z.number().default(2),
});

// A CONNECT_SENT contact that LinkedIn's own Sent-invitations ledger does
// NOT list and whose profile is not 1st-degree: the invite expired, was
// withdrawn, or was never actually sent (Dec 20 2026 reconciliation).
const UnverifiedSendItemSchema = ConnectItemSchema.extend({
  flaggedAt: z.string(),
  profileDegree: z.string().optional(),
});

// A contextual nudge for a stalled replied thread (Dec 25 2026): drafted
// by the LLM from the conversation itself, approval-gated like everything.
const NudgeItemSchema = ConnectItemSchema.extend({
  draft: z.string(),
  basedOnSnippet: z.string().default(''),
});

const QueueResponseSchema = z.object({
  connect: z.array(ConnectItemSchema),
  dm: z.array(DmItemSchema),
  // Approved DMs waiting for the automation scheduler (D11, § 8.6).
  // `.default([])` keeps an older server payload parseable.
  approvedDm: z.array(DmItemSchema).default([]),
  // Follow-ups (§ 8.7): drafts awaiting the human gate / approved + queued.
  followupDrafts: z.array(FollowupItemSchema).default([]),
  approvedFollowups: z.array(FollowupItemSchema).default([]),
  // Employer-mismatch contacts awaiting the user's call (Dec 19 2026).
  needsReview: z.array(NeedsReviewItemSchema).default([]),
  // Sends LinkedIn's ledger does not confirm (Dec 20 2026 reconciliation).
  unverifiedSends: z.array(UnverifiedSendItemSchema).default([]),
  // Contextual nudges for stalled replied threads (Dec 25 2026).
  nudgeDrafts: z.array(NudgeItemSchema).default([]),
  approvedNudges: z.array(NudgeItemSchema).default([]),
});

export type FollowupItem = z.infer<typeof FollowupItemSchema>;
export type NeedsReviewItem = z.infer<typeof NeedsReviewItemSchema>;
export type UnverifiedSendItem = z.infer<typeof UnverifiedSendItemSchema>;
export type NudgeItem = z.infer<typeof NudgeItemSchema>;

export type QueueConnectItem = z.infer<typeof ConnectItemSchema>;
export type QueueDmItem = z.infer<typeof DmItemSchema>;
export type QueueResponse = z.infer<typeof QueueResponseSchema>;

export type MarkSentKind = 'connect' | 'dm';

export interface MarkSentInput {
  readonly contactId: number;
  readonly kind: MarkSentKind;
}

const LinkedinStatusSchema = z.enum([
  'PENDING',
  'CONNECT_DRAFTED',
  'CONNECT_SENT',
  'CONNECTED',
  'DM_DRAFTED',
  'DM_APPROVED',
  'DM_SENT',
  'REPLIED',
  'DECLINED',
  'SKIPPED',
]);

const MarkSentOkSchema = z.object({
  contactId: z.number(),
  kind: z.enum(['connect', 'dm']),
  statusChange: z.object({
    from: LinkedinStatusSchema,
    to: LinkedinStatusSchema,
  }),
});

export type MarkSentOk = z.infer<typeof MarkSentOkSchema>;

// ─── keys ───────────────────────────────────────────────────────────────────

export const linkedinQueueKeys = {
  all: ['linkedin-queue'] as const,
};

/**
 * How often the Queue re-fetches while open. The inbound poll runs every
 * 60s, so a 10s refetch is enough to catch newly-drafted DMs within a tick
 * or two of them being written on the server side. Short enough that
 * leaving the page open feels alive, long enough that we're not hammering.
 */
const QUEUE_REFETCH_INTERVAL_MS = 10_000;

// ─── read ───────────────────────────────────────────────────────────────────

export function useLinkedinQueue(): UseQueryResult<QueueResponse> {
  return useQuery({
    queryKey: linkedinQueueKeys.all,
    refetchInterval: QUEUE_REFETCH_INTERVAL_MS,
    queryFn: async () => {
      const raw = await apiFetch<unknown>('/api/linkedin-queue');
      return QueueResponseSchema.parse(raw);
    },
  });
}

// ─── mutation ───────────────────────────────────────────────────────────────

/**
 * POST /mark-sent returns 202 on real transitions and 409 on
 * already_sent / illegal_state. We treat BOTH as success from the UI's
 * perspective — a 409 "already_sent" means another tab or a prior click
 * already advanced this contact, and the right UX is to refresh the queue
 * (where the item will have disappeared) rather than surface an error.
 *
 * `apiFetch` throws ApiError on 409, so we catch it here and inspect the
 * body. illegal_state is a real error (programmer bug or stale UI); we
 * re-throw. already_sent we swallow + invalidate.
 */
export function useMarkSent(): UseMutationResult<
  MarkSentOk | { kind: MarkSentKind; alreadySent: true },
  Error,
  MarkSentInput
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input) => {
      try {
        const raw = await apiFetch<unknown>('/api/linkedin-queue/mark-sent', {
          method: 'POST',
          body: input,
        });
        return MarkSentOkSchema.parse(raw);
      } catch (err) {
        // apiFetch rethrows an ApiError with the body attached. We only
        // soft-handle `already_sent`; everything else bubbles.
        if (
          err &&
          typeof err === 'object' &&
          'status' in err &&
          err.status === 409 &&
          'body' in err &&
          err.body &&
          typeof err.body === 'object' &&
          'error' in err.body &&
          err.body.error === 'already_sent'
        ) {
          return { kind: input.kind, alreadySent: true as const };
        }
        throw err;
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: linkedinQueueKeys.all });
    },
  });
}

// ─── draft-anyway (employer-mismatch override) ──────────────────────────────

const DraftAnywayOkSchema = z.object({
  contactId: z.number(),
  renderedBody: z.string(),
});

export type DraftAnywayOk = z.infer<typeof DraftAnywayOkSchema>;

/** Override a recorded employer mismatch: draft the DM anyway. The draft
 *  lands in the DM tab flagged 'override'. */
export function useDraftAnyway(): UseMutationResult<
  DraftAnywayOk,
  Error,
  { contactId: number }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input) => {
      const raw = await apiFetch<unknown>('/api/linkedin-queue/draft-anyway', {
        method: 'POST',
        body: input,
      });
      return DraftAnywayOkSchema.parse(raw);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: linkedinQueueKeys.all });
    },
  });
}

// ─── requeue-connect (unverified send → fresh invitation) ──────────────────

const RequeueConnectOkSchema = z.object({
  contactId: z.number(),
  from: LinkedinStatusSchema,
});

export type RequeueConnectOk = z.infer<typeof RequeueConnectOkSchema>;

/** Put an unverified send back in the connect queue: the server appends
 *  skip_reverted → CONNECT_DRAFTED and the scheduler sends a fresh invite. */
export function useRequeueConnect(): UseMutationResult<
  RequeueConnectOk,
  Error,
  { contactId: number }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input) => {
      const raw = await apiFetch<unknown>(
        '/api/linkedin-queue/requeue-connect',
        { method: 'POST', body: input },
      );
      return RequeueConnectOkSchema.parse(raw);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: linkedinQueueKeys.all });
    },
  });
}

// ─── mark-skipped ───────────────────────────────────────────────────────────

export type MarkSkippedKind = 'dm';

export interface MarkSkippedInput {
  readonly contactId: number;
  readonly kind: MarkSkippedKind;
}

const MarkSkippedOkSchema = z.object({
  contactId: z.number(),
  kind: z.enum(['dm']),
  statusChange: z.object({
    from: LinkedinStatusSchema,
    to: LinkedinStatusSchema,
  }),
});

export type MarkSkippedOk = z.infer<typeof MarkSkippedOkSchema>;

/**
 * Mirrors `useMarkSent`'s pattern:
 * - 202 ok → return the parsed body
 * - 409 already_skipped → treat as success (invalidate so the card
 *   disappears either way), return `{ kind, alreadySkipped: true }`
 * - any other 409 (illegal_state) + 404 + 5xx → bubble as ApiError
 *
 * On success, invalidates the queue so the skipped card falls off the DM
 * tab immediately.
 */
export function useMarkSkipped(): UseMutationResult<
  MarkSkippedOk | { kind: MarkSkippedKind; alreadySkipped: true },
  Error,
  MarkSkippedInput
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input) => {
      try {
        const raw = await apiFetch<unknown>('/api/linkedin-queue/skip', {
          method: 'POST',
          body: input,
        });
        return MarkSkippedOkSchema.parse(raw);
      } catch (err) {
        if (
          err &&
          typeof err === 'object' &&
          'status' in err &&
          err.status === 409 &&
          'body' in err &&
          err.body &&
          typeof err.body === 'object' &&
          'error' in err.body &&
          err.body.error === 'already_skipped'
        ) {
          return { kind: input.kind, alreadySkipped: true as const };
        }
        throw err;
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: linkedinQueueKeys.all });
    },
  });
}
