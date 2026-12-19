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
 * LinkedIn automation hooks (D11, § 8.6) — status / pause / resume.
 *
 *   GET  /api/linkedin-automation/status  → banner data (enabled, paused
 *        reason, send window, cap usage, mcpConfigured)
 *   POST /api/linkedin-automation/pause   → kill switch off (+ reason)
 *   POST /api/linkedin-automation/resume  → kill switch on, reason cleared
 *
 * The server enforces every guardrail; this layer only reflects state.
 */

// ─── schemas ────────────────────────────────────────────────────────────────

const CapUsageSchema = z.object({
  usedToday: z.number(),
  dayLimit: z.number(),
  usedThisWeek: z.number().optional(),
  weekLimit: z.number().optional(),
});

const AutomationStatusSchema = z.object({
  enabled: z.boolean(),
  pausedReason: z.string().nullable(),
  sendWindow: z.string(),
  withinWindow: z.boolean(),
  running: z.boolean(),
  failureStreak: z.number().default(0),
  lastFailureReason: z.string().nullable().default(null),
  skipStreak: z.number().default(0),
  lastSkipReason: z.string().nullable().default(null),
  lastTickAt: z.string().nullable().default(null),
  caps: z.object({
    connects: CapUsageSchema,
    dms: CapUsageSchema,
    followups: CapUsageSchema,
  }),
  mcpConfigured: z.boolean(),
  resumeConfigured: z.boolean().default(false),
});

export type AutomationStatus = z.infer<typeof AutomationStatusSchema>;
export type CapUsage = z.infer<typeof CapUsageSchema>;

// ─── keys ───────────────────────────────────────────────────────────────────

export const automationKeys = {
  status: ['linkedin-automation', 'status'] as const,
};

/** Matches the Queue's cadence — the banner and the lists move together. */
const STATUS_REFETCH_INTERVAL_MS = 10_000;

// ─── read ───────────────────────────────────────────────────────────────────

export function useAutomationStatus(): UseQueryResult<AutomationStatus> {
  return useQuery({
    queryKey: automationKeys.status,
    refetchInterval: STATUS_REFETCH_INTERVAL_MS,
    queryFn: async () => {
      const raw = await apiFetch<unknown>('/api/linkedin-automation/status');
      return AutomationStatusSchema.parse(raw);
    },
  });
}

// ─── mutations ──────────────────────────────────────────────────────────────

export function usePauseAutomation(): UseMutationResult<
  unknown,
  Error,
  { reason?: string } | undefined
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input) =>
      apiFetch<unknown>('/api/linkedin-automation/pause', {
        method: 'POST',
        body: input ?? {},
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: automationKeys.status });
    },
  });
}

export function useResumeAutomation(): UseMutationResult<unknown, Error, void> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<unknown>('/api/linkedin-automation/resume', {
        method: 'POST',
        body: {},
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: automationKeys.status });
    },
  });
}
