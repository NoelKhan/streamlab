import type pg from 'pg';

export const WINDOW_S = 15 * 60;

const WINDOW_START = `to_timestamp(floor(extract(epoch from now()) / $2) * $2)`;

/**
 * Fixed-window counter. Counts this hit and returns true while the count is within `limit`.
 */
export async function hit(
  pool: pg.Pool,
  key: string,
  limit: number,
  windowSec: number = WINDOW_S,
): Promise<boolean> {
  const { rows } = await pool.query<{ count: number }>(
    `insert into rate_limits (key, window_start, count)
     values ($1, ${WINDOW_START}, 1)
     on conflict (key, window_start) do update set count = rate_limits.count + 1
     returning count`,
    [key, windowSec],
  );
  return (rows[0]?.count ?? 1) <= limit;
}

/** Gives back one hit in the active window (floor of zero). */
export async function unhit(
  pool: pg.Pool,
  key: string,
  windowSec: number = WINDOW_S,
): Promise<void> {
  await pool.query(
    `update rate_limits set count = greatest(count - 1, 0)
      where key = $1 and window_start = ${WINDOW_START}`,
    [key, windowSec],
  );
}
