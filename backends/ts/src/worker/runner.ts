import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import client from 'prom-client';
import { claim, complete, extendLease, fail, type Job, type JobKind } from '../jobs/queue.js';

export interface JobContext {
  pool: pg.Pool;
  log: WorkerLog;
}

export type Handler = (job: Job, ctx: JobContext) => Promise<void>;
export type Handlers = Partial<Record<JobKind, Handler>>;
export type WorkerLog = (level: 'info' | 'warn' | 'error', msg: string, extra?: unknown) => void;

export interface WorkerMetrics {
  registry: client.Registry;
  jobsTotal: client.Counter<'kind' | 'result'>;
  jobSeconds: client.Histogram<'kind'>;
}

/** The worker's own registry, separate from the API's. */
export function createWorkerMetrics(): WorkerMetrics {
  const registry = new client.Registry();
  const jobsTotal = new client.Counter({
    name: 'worker_jobs_total',
    help: 'Jobs processed by the worker, by kind and result',
    labelNames: ['kind', 'result'] as const,
    registers: [registry],
  });
  const jobSeconds = new client.Histogram({
    name: 'worker_job_seconds',
    help: 'Job handler duration in seconds',
    labelNames: ['kind'] as const,
    buckets: [0.1, 0.5, 1, 5, 15, 60, 300, 900, 1800],
    registers: [registry],
  });
  return { registry, jobsTotal, jobSeconds };
}

/** Serves GET /metrics from the registry. Resolves once listening. */
export async function startMetricsServer(
  registry: client.Registry,
  port: number,
  host = '127.0.0.1',
): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    registry.metrics().then(
      (body) => res.writeHead(200, { 'content-type': registry.contentType }).end(body),
      () => res.writeHead(500).end(),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}

export interface RunWorkerOptions {
  pool: pg.Pool;
  handlers: Handlers;
  signal: AbortSignal;
  pollMs?: number;
  heartbeatMs?: number;
  leaseSec?: number;
  metrics?: WorkerMetrics;
  log?: WorkerLog;
}

const defaultLog: WorkerLog = (level, msg, extra) => {
  const line = extra === undefined ? [msg] : [msg, extra];
  if (level === 'info') console.log(...line);
  else console.error(`[${level}]`, ...line);
};

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** Waits ms, or less if the signal aborts. */
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  await sleep(ms, undefined, { signal }).catch(() => undefined);
}

/**
 * Claims and runs jobs until the signal aborts. An in-flight job always runs to the end;
 * a crashed process leaves its lease to expire and the job is claimed again.
 */
export async function runWorker(opts: RunWorkerOptions): Promise<void> {
  const { pool, handlers, signal } = opts;
  const pollMs = opts.pollMs ?? 1000;
  const heartbeatMs = opts.heartbeatMs ?? 30_000;
  const leaseSec = opts.leaseSec ?? 600;
  const metrics = opts.metrics ?? createWorkerMetrics();
  const log = opts.log ?? defaultLog;

  while (!signal.aborted) {
    let job: Job | null;
    try {
      job = await claim(pool, { leaseSec });
    } catch (err) {
      log('error', 'claim failed', err);
      await pause(pollMs, signal);
      continue;
    }
    if (!job) {
      await pause(pollMs, signal);
      continue;
    }
    await runJob(job, { pool, handlers, leaseSec, heartbeatMs, metrics, log });
  }
}

async function runJob(
  job: Job,
  o: {
    pool: pg.Pool;
    handlers: Handlers;
    leaseSec: number;
    heartbeatMs: number;
    metrics: WorkerMetrics;
    log: WorkerLog;
  },
): Promise<void> {
  const { pool, log } = o;
  const handler = o.handlers[job.kind];
  const stopTimer = o.metrics.jobSeconds.startTimer({ kind: job.kind });
  let beating = false;
  const heartbeat = setInterval(() => {
    if (beating) return;
    beating = true;
    extendLease(pool, job, o.leaseSec)
      .then((ok) => {
        if (!ok) log('warn', `job ${job.id} lost its lease`);
      })
      .catch((err: unknown) => log('warn', `lease extension failed for job ${job.id}`, err))
      .finally(() => (beating = false));
  }, o.heartbeatMs);

  let result: 'done' | 'error';
  let err: Error | null = null;
  try {
    if (!handler) throw new Error(`no handler for kind ${job.kind}`);
    await handler(job, { pool, log });
    result = 'done';
  } catch (e) {
    err = toError(e);
    result = 'error';
  } finally {
    clearInterval(heartbeat);
    stopTimer();
  }
  o.metrics.jobsTotal.inc({ kind: job.kind, result });

  try {
    const updated = err ? await fail(pool, job, err) : await complete(pool, job);
    if (!updated) {
      log('warn', `job ${job.id} attempt ${job.attempts} was re-claimed; result not recorded`);
    } else if (err) {
      log('warn', `job ${job.id} (${job.kind}) failed attempt ${job.attempts}`, err.message);
    }
  } catch (e) {
    // the lease will expire and the job is claimed again
    log('error', `could not record result of job ${job.id}`, e);
  }
}
