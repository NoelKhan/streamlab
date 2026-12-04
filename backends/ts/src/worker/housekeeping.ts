import { reapExpired, type Queryable } from '../jobs/queue.js';

export { reapExpired };

/** Deletes rate-limit windows that started more than a day ago. */
export async function pruneRateLimits(pool: Queryable): Promise<number> {
  const res = await pool.query(
    `delete from rate_limits where window_start < now() - interval '1 day'`,
  );
  return res.rowCount ?? 0;
}

/** Deletes viewer heartbeats not seen for 10 minutes. */
export async function pruneHeartbeats(pool: Queryable): Promise<number> {
  const res = await pool.query(
    `delete from viewer_heartbeats where seen_at < now() - interval '10 minutes'`,
  );
  return res.rowCount ?? 0;
}

/** One housekeeping pass; each step runs even if an earlier one fails. */
export async function runHousekeeping(
  pool: Queryable,
  log: (msg: string, err: unknown) => void,
): Promise<void> {
  const steps = { reapExpired, pruneRateLimits, pruneHeartbeats };
  for (const [name, step] of Object.entries(steps)) {
    try {
      await step(pool);
    } catch (err) {
      log(`housekeeping ${name} failed`, err);
    }
  }
}
