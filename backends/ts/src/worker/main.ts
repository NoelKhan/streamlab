import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import { createStorage } from '../storage.js';
import { runHousekeeping } from './housekeeping.js';
import path from 'node:path';
import { handleFinalize } from './finalize.js';
import { defaultTmpRoot, handleTranscode } from './transcode.js';
import { createWorkerMetrics, runWorker, startMetricsServer, type Handlers } from './runner.js';

const HOUSEKEEPING_MS = 60_000;

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  // the API process applies migrations; the worker only uses the schema
  const pool = createPool(config.databaseUrl);
  const storage = createStorage(config);
  const deps = { pool, storage, tmpRoot: defaultTmpRoot() };
  const finalizeDeps = { ...deps, recordingsDir: path.resolve(config.recordingsDir) };
  const handlers: Handlers = {
    transcode: (job) => handleTranscode(job, deps),
    finalize_recording: (job) => handleFinalize(job, finalizeDeps),
  };
  const metrics = createWorkerMetrics();
  const metricsServer = await startMetricsServer(
    metrics.registry,
    config.workerMetricsPort,
    config.workerMetricsHost,
  );

  const ac = new AbortController();
  const onSignal = (): void => {
    if (ac.signal.aborted) return;
    console.log('worker stopping after the current job');
    ac.abort();
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  const log = (msg: string, err: unknown): void => console.error(msg, err);
  const housekeeping = setInterval(() => void runHousekeeping(pool, log), HOUSEKEEPING_MS);
  void runHousekeeping(pool, log);

  try {
    await runWorker({ pool, handlers, signal: ac.signal, metrics });
  } finally {
    clearInterval(housekeeping);
    await new Promise<void>((resolve) => metricsServer.close(() => resolve()));
    await pool.end().catch((err: unknown) => console.error('error closing pool', err));
  }
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error('worker failed', err);
  process.exit(1);
});
