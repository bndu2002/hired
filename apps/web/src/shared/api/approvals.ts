import {
  useMutation,
  useQueryClient,
  type UseMutationResult,
} from '@tanstack/react-query';
import { z } from 'zod';
import { apiFetch } from './client.js';
import { linkedinQueueKeys } from './linkedinQueue.js';

/**
 * Approvals hook (D11, § 8.6) — the human gate's client side.
 *
 *   POST /api/approvals/:contactId/approve-dm  body { text }
 *
 * The text sent here is EXACTLY what the automation will send on LinkedIn
 * (the server stores it verbatim before flipping the status). A 409
 * `already_approved` is treated as success — another tab won the race and
 * the queue invalidation makes the card move to the Approved section.
 */

const ApproveDmOkSchema = z.object({
  ok: z.literal(true),
  from: z.string(),
  to: z.string(),
});

export interface ApproveDmInput {
  readonly contactId: number;
  readonly text: string;
  /** Also send the resume as a follow-on file message in the thread. */
  readonly attachResume?: boolean;
}

export type ApproveDmResult =
  | z.infer<typeof ApproveDmOkSchema>
  | { alreadyApproved: true };

/** Approve a drafted follow-up with the exact (possibly edited) text. */
export function useApproveFollowup(): UseMutationResult<
  unknown,
  Error,
  ApproveDmInput
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input) =>
      apiFetch<unknown>(`/api/approvals/${input.contactId}/approve-followup`, {
        method: 'POST',
        body: { text: input.text },
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: linkedinQueueKeys.all });
    },
  });
}

/** Dismiss a drafted/approved follow-up — the contact's status is untouched. */
export function useDismissFollowup(): UseMutationResult<
  unknown,
  Error,
  { contactId: number }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input) =>
      apiFetch<unknown>(`/api/approvals/${input.contactId}/dismiss-followup`, {
        method: 'POST',
        body: {},
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: linkedinQueueKeys.all });
    },
  });
}

/** Approve a drafted conversation nudge with the exact text (Dec 25 2026). */
export function useApproveNudge(): UseMutationResult<
  unknown,
  Error,
  ApproveDmInput
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input) =>
      apiFetch<unknown>(`/api/approvals/${input.contactId}/approve-nudge`, {
        method: 'POST',
        body: { text: input.text },
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: linkedinQueueKeys.all });
    },
  });
}

/** Dismiss a nudge — "stop nudging this thread"; watching continues. */
export function useDismissNudge(): UseMutationResult<
  unknown,
  Error,
  { contactId: number }
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input) =>
      apiFetch<unknown>(`/api/approvals/${input.contactId}/dismiss-nudge`, {
        method: 'POST',
        body: {},
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: linkedinQueueKeys.all });
    },
  });
}

export function useApproveDm(): UseMutationResult<
  ApproveDmResult,
  Error,
  ApproveDmInput
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input) => {
      try {
        const raw = await apiFetch<unknown>(
          `/api/approvals/${input.contactId}/approve-dm`,
          {
            method: 'POST',
            body: input.attachResume
              ? { text: input.text, attachResume: true }
              : { text: input.text },
          },
        );
        return ApproveDmOkSchema.parse(raw);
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
          err.body.error === 'already_approved'
        ) {
          return { alreadyApproved: true as const };
        }
        throw err;
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: linkedinQueueKeys.all });
    },
  });
}
