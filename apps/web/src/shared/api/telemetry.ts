import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { z } from 'zod';
import { apiFetch } from './client.js';

/**
 * Dashboard telemetry hooks (Phase 6.3 / 6.4): the D6 daily run counter
 * and the live provider-credit self-reports.
 */

// ─── daily cap ──────────────────────────────────────────────────────────────

const DailyCapSchema = z.object({ used: z.number(), max: z.number() });
export type DailyCap = z.infer<typeof DailyCapSchema>;

export function useDailyCap(): UseQueryResult<DailyCap> {
  return useQuery({
    queryKey: ['daily-cap'],
    refetchInterval: 30_000,
    queryFn: async () =>
      DailyCapSchema.parse(await apiFetch<unknown>('/api/daily-cap')),
  });
}

// ─── provider credits ───────────────────────────────────────────────────────

const ProviderCreditSchema = z.object({
  name: z.string(),
  kind: z.enum(['discovery', 'email_finder', 'email_verifier']),
  creditsRemaining: z.number().nullable(),
});
const ProviderCreditsResponseSchema = z.object({
  providers: z.array(ProviderCreditSchema),
  cachedAt: z.string(),
});
export type ProviderCredit = z.infer<typeof ProviderCreditSchema>;

export function useProviderCredits(): UseQueryResult<
  z.infer<typeof ProviderCreditsResponseSchema>
> {
  return useQuery({
    queryKey: ['provider-credits'],
    // The server caches for 10 min; match it so we never force refreshes.
    refetchInterval: 10 * 60_000,
    staleTime: 10 * 60_000,
    queryFn: async () =>
      ProviderCreditsResponseSchema.parse(
        await apiFetch<unknown>('/api/provider-credits'),
      ),
  });
}
