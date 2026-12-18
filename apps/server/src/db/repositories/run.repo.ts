/**
 * Run repository — one row per Run Agent click.
 *
 * See .kiro/specs/hired/design.md § 5.
 */

import { pool } from '../client.js';

export type RunChannels = 'gmail' | 'linkedin' | 'both';
export type RunStatus = 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';

export interface Run {
  id: number;
  jobId: number;
  channels: RunChannels;
  status: RunStatus;
  markedAsInterview: boolean;
  createdAt: string;
  completedAt: string | null;
}

interface RunRow {
  id: number;
  job_id: number;
  channels: string;
  status: string;
  marked_as_interview: boolean;
  created_at: Date;
  completed_at: Date | null;
}

function rowToRun(r: RunRow): Run {
  return {
    id: r.id,
    jobId: r.job_id,
    channels: r.channels as RunChannels,
    status: r.status as RunStatus,
    markedAsInterview: r.marked_as_interview,
    createdAt: r.created_at.toISOString(),
    completedAt: r.completed_at?.toISOString() ?? null,
  };
}

export interface PriorCompanyOutreach {
  readonly runId: number;
  readonly jobId: number;
  readonly jobTitle: string;
  readonly lastRunAt: string;
  readonly contactedCount: number;
}

/**
 * The most recent prior run at this company (case-insensitive name match)
 * where outreach actually started — i.e. at least one contact moved past
 * PENDING on either channel. Null when the company is fresh.
 *
 * Powers the run-once-per-company guard (batch feedback #1, Dec 2026):
 * discovery warns-and-blocks before spending credits or a cap slot when
 * the company was already worked, with an explicit Run-anyway override.
 */
export async function findPriorCompanyOutreach(
  companyName: string,
): Promise<PriorCompanyOutreach | null> {
  const result = await pool.query<{
    run_id: number;
    job_id: number;
    job_title: string;
    created_at: Date;
    contacted_count: string;
  }>(
    `
    SELECT r.id AS run_id,
           j.id AS job_id,
           j.job_title,
           r.created_at,
           (SELECT COUNT(*) FROM contacts c
             WHERE c.run_id = r.id
               AND (c.linkedin_status <> 'PENDING' OR c.gmail_status <> 'PENDING')
           ) AS contacted_count
      FROM runs r
      JOIN jobs j ON j.id = r.job_id
     WHERE LOWER(j.company_name) = LOWER($1)
       AND EXISTS (SELECT 1 FROM contacts c
                    WHERE c.run_id = r.id
                      AND (c.linkedin_status <> 'PENDING' OR c.gmail_status <> 'PENDING'))
     ORDER BY r.created_at DESC
     LIMIT 1
    `,
    [companyName],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    runId: row.run_id,
    jobId: row.job_id,
    jobTitle: row.job_title,
    lastRunAt: row.created_at.toISOString(),
    contactedCount: Number(row.contacted_count),
  };
}

export async function createRun(input: {
  jobId: number;
  channels: RunChannels;
}): Promise<Run> {
  const result = await pool.query<RunRow>(
    `
    INSERT INTO runs (job_id, channels, status)
    VALUES ($1, $2, 'IN_PROGRESS')
    RETURNING *
    `,
    [input.jobId, input.channels],
  );
  const row = result.rows[0];
  if (!row) throw new Error('createRun: no row returned');
  return rowToRun(row);
}

/**
 * Toggle the interview flag on a run (Phase 6.2). Spec deviation, noted in
 * tasks.md: the spec wanted a `marked_as_interview` event too, but events
 * require a contact_id and this is a run-level fact — the column is the
 * record. User-driven only (the My Activity button).
 */
export async function updateMarkedAsInterview(
  runId: number,
  marked: boolean,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE runs SET marked_as_interview = $2 WHERE id = $1`,
    [runId, marked],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function updateStatus(
  runId: number,
  status: RunStatus,
): Promise<void> {
  // Explicit cast on $2 — Postgres can't deduce whether it's VARCHAR (column type)
  // or text (string literal comparison in the CASE). Error 42P08 without it.
  await pool.query(
    `UPDATE runs
       SET status = $2::varchar,
           completed_at = CASE WHEN $2::varchar IN ('COMPLETED','FAILED') THEN now() ELSE completed_at END
       WHERE id = $1`,
    [runId, status],
  );
}

export async function getRunById(id: number): Promise<Run | null> {
  const result = await pool.query<RunRow>('SELECT * FROM runs WHERE id = $1', [id]);
  const row = result.rows[0];
  return row ? rowToRun(row) : null;
}
