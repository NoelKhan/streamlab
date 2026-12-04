import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPool, migrate } from '../src/db.js';
import {
  claim,
  complete,
  enqueue,
  extendLease,
  fail,
  reapExpired,
  type Job,
} from '../src/jobs/queue.js';
import { pruneHeartbeats, pruneRateLimits } from '../src/worker/housekeeping.js';
import { createWorkerMetrics, runWorker, type Handler } from '../src/worker/runner.js';
import { MIGRATIONS_DIR, TEST_DATABASE_URL, resetSchema } from './helpers.js';

let pool: pg.Pool;

beforeAll(async () => {
  pool = createPool(TEST_DATABASE_URL);
  await resetSchema(pool);
  await migrate(pool, MIGRATIONS_DIR);
});
afterAll(async () => pool.end());
beforeEach(async () => {
  await pool.query('delete from jobs');
});

interface JobRow {
  status: string;
  attempts: number;
  last_error: string | null;
  backoff_s: number | null;
}

async function row(id: string): Promise<JobRow> {
  const { rows } = await pool.query<JobRow>(
    `select status, attempts, last_error,
            extract(epoch from run_after - now())::float8 as backoff_s
       from jobs where id = $1`,
    [id],
  );
  return rows[0]!;
}

async function makeRunnable(id: string): Promise<void> {
  await pool.query(`update jobs set run_after = now() where id = $1`, [id]);
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('job queue', () => {
  it('two concurrent claims never get the same job', async () => {
    const N = 20;
    for (let i = 0; i < N; i++) await enqueue(pool, 'transcode', { i });
    const many = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 2 * N });
    try {
      const claims = await Promise.all(
        Array.from({ length: 2 * N }, () => claim(many, { leaseSec: 600 })),
      );
      const ids = claims.filter((j): j is Job => j !== null).map((j) => j.id);
      expect(ids).toHaveLength(N);
      expect(new Set(ids).size).toBe(N);
      const { rows } = await pool.query<{ n: number }>(
        `select count(*)::int as n from jobs where status = 'running' and attempts = 1`,
      );
      expect(rows[0]!.n).toBe(N);
    } finally {
      await many.end();
    }
  });

  it('claim respects run_after and the kinds filter', async () => {
    await enqueue(pool, 'transcode', {}, { runAfter: new Date(Date.now() + 60_000) });
    expect(await claim(pool, { leaseSec: 600 })).toBeNull();
    const id = await enqueue(pool, 'finalize_recording', { s: 1 });
    expect(await claim(pool, { leaseSec: 600, kinds: ['transcode'] })).toBeNull();
    const job = await claim(pool, { leaseSec: 600, kinds: ['finalize_recording'] });
    expect(job?.id).toBe(id);
    expect(job?.kind).toBe('finalize_recording');
    expect(job?.payload).toEqual({ s: 1 });
    expect(job?.attempts).toBe(1);
  });

  it('failed job is retried with backoff then marked failed after 3 attempts with last_error', async () => {
    const id = await enqueue(pool, 'transcode', {});

    const j1 = (await claim(pool, { leaseSec: 600 }))!;
    expect(await fail(pool, j1, new Error('boom 1'))).toBe(true);
    let r = await row(id);
    expect(r.status).toBe('queued');
    expect(r.last_error).toBe('boom 1');
    expect(r.backoff_s).toBeGreaterThan(8); // 5s * 2^1
    expect(r.backoff_s).toBeLessThanOrEqual(10);
    expect(await claim(pool, { leaseSec: 600 })).toBeNull();

    await makeRunnable(id);
    const j2 = (await claim(pool, { leaseSec: 600 }))!;
    expect(j2.attempts).toBe(2);
    await fail(pool, j2, new Error('boom 2'));
    r = await row(id);
    expect(r.status).toBe('queued');
    expect(r.backoff_s).toBeGreaterThan(18); // 5s * 2^2
    expect(r.backoff_s).toBeLessThanOrEqual(20);

    await makeRunnable(id);
    const j3 = (await claim(pool, { leaseSec: 600 }))!;
    expect(j3.attempts).toBe(3);
    await fail(pool, j3, new Error('boom 3'));
    r = await row(id);
    expect(r.status).toBe('failed');
    expect(r.attempts).toBe(3);
    expect(r.last_error).toBe('boom 3');
    expect(await claim(pool, { leaseSec: 600 })).toBeNull();
  });

  it('truncates last_error to 2000 chars', async () => {
    const id = await enqueue(pool, 'transcode', {});
    const job = (await claim(pool, { leaseSec: 600 }))!;
    await fail(pool, job, new Error('x'.repeat(5000)));
    expect((await row(id)).last_error).toHaveLength(2000);
  });

  it('a running job whose lease expired is claimed again (attempts incremented)', async () => {
    const { rows } = await pool.query<{ id: string }>(
      `insert into jobs (kind, status, attempts, leased_until)
       values ('transcode', 'running', 1, now() - interval '1 second') returning id`,
    );
    const job = await claim(pool, { leaseSec: 600 });
    expect(job?.id).toBe(rows[0]!.id);
    expect(job?.attempts).toBe(2);
    expect(job?.status).toBe('running');
    expect(job!.leasedUntil!.getTime()).toBeGreaterThan(Date.now() + 500_000);
  });

  it('a stale worker cannot complete or fail a re-claimed job', async () => {
    const id = await enqueue(pool, 'transcode', {});
    const stale = (await claim(pool, { leaseSec: 600 }))!;
    await pool.query(`update jobs set leased_until = now() - interval '1 second' where id = $1`, [
      id,
    ]);
    const fresh = (await claim(pool, { leaseSec: 600 }))!;
    expect(fresh.attempts).toBe(2);
    expect(await complete(pool, stale)).toBe(false);
    expect(await fail(pool, stale, new Error('late'))).toBe(false);
    expect(await extendLease(pool, stale, 600)).toBe(false);
    expect((await row(id)).status).toBe('running');
    expect(await extendLease(pool, fresh, 600)).toBe(true);
    expect(await complete(pool, fresh)).toBe(true);
    expect((await row(id)).status).toBe('done');
  });

  it('expired leases at 3 attempts are not reclaimed and are reaped as failed', async () => {
    const { rows } = await pool.query<{ id: string }>(
      `insert into jobs (kind, status, attempts, leased_until)
       values ('transcode', 'running', 3, now() - interval '1 second') returning id`,
    );
    const id = rows[0]!.id;
    expect(await claim(pool, { leaseSec: 600 })).toBeNull();
    expect(await reapExpired(pool)).toBe(1);
    const r = await row(id);
    expect(r.status).toBe('failed');
    expect(r.last_error).toBe('lease expired after 3 attempts');
  });

  it('a crash loop (lease expired, attempts exhausted) leaves the video failed, not processing', async () => {
    const owner = await pool.query<{ id: string }>(
      `insert into users (email, password_hash) values ($1, 'x') returning id`,
      [`${randomUUID()}@example.com`],
    );
    const video = await pool.query<{ id: string }>(
      `insert into videos (owner_id, title, status, progress) values ($1, 't', 'processing', 40)
       returning id`,
      [owner.rows[0]!.id],
    );
    const videoId = video.rows[0]!.id;
    const jobId = await enqueue(pool, 'transcode', { video_id: videoId });
    // three workers lease the job and die: no handler ever runs a failure path
    for (let i = 0; i < 3; i++) {
      await makeRunnable(jobId);
      const job = await claim(pool, { leaseSec: 600 });
      expect(job?.id).toBe(jobId);
      await pool.query(`update jobs set leased_until = now() - interval '1 second' where id = $1`, [
        jobId,
      ]);
    }
    expect(await claim(pool, { leaseSec: 600 })).toBeNull();
    expect(await reapExpired(pool)).toBe(1);
    expect((await row(jobId)).status).toBe('failed');
    const after = await pool.query<{ status: string; error: string }>(
      'select status, error from videos where id = $1',
      [videoId],
    );
    expect(after.rows[0]!.status).toBe('failed');
    expect(after.rows[0]!.error).toMatch(/did not finish/);
  });

  it('enqueue inside a rolled-back transaction leaves no job', async () => {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const id = await enqueue(client, 'transcode', { x: 1 });
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      await client.query('rollback');
    } finally {
      client.release();
    }
    const { rows } = await pool.query<{ n: number }>('select count(*)::int as n from jobs');
    expect(rows[0]!.n).toBe(0);
  });
});

describe('worker loop', () => {
  it('abort lets the in-flight job complete', async () => {
    const id = await enqueue(pool, 'transcode', {});
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started = false;
    const handler: Handler = async () => {
      started = true;
      await gate;
    };
    const metrics = createWorkerMetrics();
    const ac = new AbortController();
    const done = runWorker({
      pool,
      handlers: { transcode: handler },
      signal: ac.signal,
      pollMs: 20,
      metrics,
      log: () => undefined,
    });
    await waitFor(async () => started);
    ac.abort();
    await new Promise((r) => setTimeout(r, 50));
    expect((await row(id)).status).toBe('running');
    release();
    await done;
    expect((await row(id)).status).toBe('done');
    const text = await metrics.registry.metrics();
    expect(text).toMatch(/worker_jobs_total\{kind="transcode",result="done"\} 1/);
    expect(text).toMatch(/worker_job_seconds_count\{kind="transcode"\} 1/);
  });

  it('a throwing handler fails the job; an unknown kind fails with no handler', async () => {
    const bad = await enqueue(pool, 'transcode', {});
    const orphan = await enqueue(pool, 'finalize_recording', {});
    const ac = new AbortController();
    const done = runWorker({
      pool,
      handlers: {
        transcode: async () => {
          throw new Error('ffmpeg exploded');
        },
      },
      signal: ac.signal,
      pollMs: 20,
      metrics: createWorkerMetrics(),
      log: () => undefined,
    });
    await waitFor(async () => (await row(bad)).last_error !== null);
    await waitFor(async () => (await row(orphan)).last_error !== null);
    ac.abort();
    await done;
    expect((await row(bad)).last_error).toBe('ffmpeg exploded');
    expect((await row(bad)).status).toBe('queued');
    expect((await row(orphan)).last_error).toBe('no handler for kind finalize_recording');
  });

  it('heartbeat extends the lease while the handler runs', async () => {
    const id = await enqueue(pool, 'transcode', {});
    const ac = new AbortController();
    const seen: number[] = [];
    const done = runWorker({
      pool,
      handlers: {
        transcode: async () => {
          for (let i = 0; i < 3; i++) {
            await new Promise((r) => setTimeout(r, 120));
            const { rows } = await pool.query<{ s: number }>(
              `select extract(epoch from leased_until - now())::float8 as s from jobs where id = $1`,
              [id],
            );
            seen.push(rows[0]!.s);
          }
        },
      },
      signal: ac.signal,
      pollMs: 20,
      heartbeatMs: 50,
      leaseSec: 1,
      metrics: createWorkerMetrics(),
      log: () => undefined,
    });
    await waitFor(async () => (await row(id)).status === 'done');
    ac.abort();
    await done;
    // without the heartbeat the 1s lease would have run out by the third check (~360ms)
    expect(Math.min(...seen)).toBeGreaterThan(0.7);
  });
});

describe('housekeeping', () => {
  it('pruneRateLimits deletes windows older than a day', async () => {
    const key = `hk:${randomUUID()}`;
    await pool.query(
      `insert into rate_limits (key, window_start, count) values
         ($1, now() - interval '2 days', 1), ($1, now(), 1)`,
      [key],
    );
    await pruneRateLimits(pool);
    const { rows } = await pool.query<{ n: number }>(
      'select count(*)::int as n from rate_limits where key = $1',
      [key],
    );
    expect(rows[0]!.n).toBe(1);
  });

  it('pruneHeartbeats deletes heartbeats older than 10 minutes', async () => {
    const { rows: users } = await pool.query<{ id: string }>(
      `insert into users (email, password_hash) values ($1, 'x') returning id`,
      [`${randomUUID()}@example.com`],
    );
    const { rows: chans } = await pool.query<{ id: string }>(
      `insert into channels (owner_id, name, stream_key_hash) values ($1, 'c', 'h') returning id`,
      [users[0]!.id],
    );
    const ch = chans[0]!.id;
    await pool.query(
      `insert into viewer_heartbeats (channel_id, viewer_id, seen_at) values
         ($1, 'old', now() - interval '11 minutes'), ($1, 'new', now())`,
      [ch],
    );
    await pruneHeartbeats(pool);
    const { rows } = await pool.query<{ viewer_id: string }>(
      'select viewer_id from viewer_heartbeats where channel_id = $1',
      [ch],
    );
    expect(rows.map((r) => r.viewer_id)).toEqual(['new']);
  });
});
