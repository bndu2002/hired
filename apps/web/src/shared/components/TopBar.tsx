import { useDailyCap } from '../api/telemetry.js';

/**
 * Top bar — carries the D6 daily-run counter (Phase 6.3). The cap itself is
 * enforced server-side by the orchestrator; this is the visibility layer.
 */
export function TopBar() {
  const cap = useDailyCap();
  const used = cap.data?.used;
  const max = cap.data?.max;
  const atCap = used !== undefined && max !== undefined && used >= max;

  return (
    <header className="flex h-12 shrink-0 items-center justify-between border-b border-slate-200 bg-white px-6">
      <div className="text-sm text-slate-500">
        {/* Breadcrumb — filled by pages via <Outlet context> in a later phase */}
      </div>
      <div className="flex items-center gap-4 text-xs text-slate-500">
        <span
          className={
            'rounded px-2 py-0.5 font-medium tabular-nums ' +
            (atCap
              ? 'bg-amber-100 text-amber-800'
              : 'bg-slate-100 text-slate-600')
          }
          title={
            atCap
              ? 'Daily run cap reached (D6) — resets at midnight local time.'
              : 'Run Agent runs used today (D6 cap). Resets at midnight local time.'
          }
        >
          {used ?? '–'}/{max ?? 4} today
        </span>
      </div>
    </header>
  );
}
