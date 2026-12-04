import type pg from 'pg';

export type JobKind = 'transcode' | 'finalize_recording';
export type JobStatus = 'queued' | 'running' | 'done' | 'failed';

export interface Job {
  id: string;
  kind: JobKind;
  payload: Record<string, unknown>;
  status: JobStatus;
  attempts: number;
  runAfter: Date;
  leasedUntil: Date | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** The claimed attempt of a job; complete/fail/extendLease only act on that attempt. */
export type ClaimedJob = Pick<Job, 'id' | 'attempts'>;

/** A pool, or a client inside the caller's transaction. */
export type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>;

export const MAX_ATTEMPTS = 3;
export const BACKOFF_BASE_S = 5;
export const MAX_ERROR_LENGTH = 2000;

interface JobRow {
  id: string;
  kind: JobKind;
  payload: Record<string, unknown>;
  status: JobStatus;
  attempts: number;
  run_after: Date;
  leased_until: Date | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

function toJob(r: JobRow): Job {
  return {
    id: r.id,
    kind: r.kind,
    payload: r.payload,
    status: r.status,
    attempts: r.attempts,
    runAfter: r.run_after,
    leasedUntil: r.leased_until,
    lastError: r.last_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function enqueue(
  db: Queryable,
  kind: JobKind,
  payload: Record<string, unknown>,
  opts: { runAfter?: Date } = {},
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into jobs (kind, payload, run_after)
     values ($1, $2, coalesce($3::timestamptz, now()))
     returning id`,
    [kind, JSON.stringify(payload), opts.runAfter ?? null],
  );
  return rows[0]!.id;
}

/**
 * Leases the next runnable job: a queued job that is due, or a running job whose lease
 * expired with attempts left. One statement, so concurrent claimers never share a job.
 */
export async function claim(
  pool: Queryable,
  opts: { leaseSec: number; kinds?: string[] },
): Promise<Job | null> {
  const { rows } = await pool.query<JobRow>(
    `update jobs set status = 'running', attempts = attempts + 1,
            leased_until = now() + make_interval(secs => $1), updated_at = now()
      where id = (select id from jobs
                   where ((status = 'queued' and run_after <= now())
                       or (status = 'running' and leased_until < now() and attempts < $3))
                     and ($2::text[] is null or kind = any($2))
                   order by run_after
                   for update skip locked
                   limit 1)
      returning *`,
    [opts.leaseSec, opts.kinds ?? null, MAX_ATTEMPTS],
  );
  return rows[0] ? toJob(rows[0]) : null;
}

/** Marks the claimed attempt done. False when the lease was lost to a newer attempt. */
export async function complete(pool: Queryable, job: ClaimedJob): Promise<boolean> {
  const res = await pool.query(
    `update jobs set status = 'done', leased_until = null, updated_at = now()
      where id = $1 and status = 'running' and attempts = $2`,
    [job.id, job.attempts],
  );
  return res.rowCount === 1;
}

/**
 * Records the error and requeues with backoff 5s * 2^attempts, or marks the job failed
 * once it has used MAX_ATTEMPTS. False when the lease was lost to a newer attempt.
 */
export async function fail(pool: Queryable, job: ClaimedJob, err: Error): Promise<boolean> {
  // Postgres text cannot hold NUL bytes, which ffmpeg stderr can contain
  const message = (err.message || String(err)).replaceAll('\0', '').slice(0, MAX_ERROR_LENGTH);
  const res = await pool.query(
    `update jobs set
            status = case when attempts >= $3 then 'failed' else 'queued' end,
            run_after = case when attempts >= $3 then run_after
                             else now() + make_interval(secs => $4 * power(2, attempts)) end,
            leased_until = null, last_error = $5, updated_at = now()
      where id = $1 and status = 'running' and attempts = $2`,
    [job.id, job.attempts, MAX_ATTEMPTS, BACKOFF_BASE_S, message],
  );
  return res.rowCount === 1;
}

/** Pushes the lease out by leaseSec from now. False when the lease was lost. */
export async function extendLease(
  pool: Queryable,
  job: ClaimedJob,
  leaseSec: number,
): Promise<boolean> {
  const res = await pool.query(
    `update jobs set leased_until = now() + make_interval(secs => $3), updated_at = now()
      where id = $1 and status = 'running' and attempts = $2`,
    [job.id, job.attempts, leaseSec],
  );
  return res.rowCount === 1;
}

/**
 * Fails running jobs whose lease expired after the last attempt (a crash loop), and fails the
 * video such a job was working on: no handler ran its failure path because the worker died.
 * Returns the number of jobs reaped.
 */
export async function reapExpired(pool: Queryable): Promise<number> {
  const res = await pool.query(
    `with reaped as (
       update jobs set status = 'failed', leased_until = null,
              last_error = 'lease expired after ' || attempts || ' attempts', updated_at = now()
        where status = 'running' and leased_until < now() and attempts >= $1
        returning kind, payload
     ), failed_videos as (
       update videos v set status = 'failed',
              error = 'processing did not finish: the worker stopped ' || $1 || ' times',
              updated_at = now()
         from reaped r
        where ((r.kind = 'transcode' and v.id::text = r.payload->>'video_id')
            or (r.kind = 'finalize_recording'
                and v.live_session_id::text = r.payload->>'live_session_id'))
          and v.status in ('draft', 'uploaded', 'processing')
       returning v.id
     )
     select (select count(*) from reaped)::int as n`,
    [MAX_ATTEMPTS],
  );
  return (res.rows[0] as { n: number } | undefined)?.n ?? 0;
}
