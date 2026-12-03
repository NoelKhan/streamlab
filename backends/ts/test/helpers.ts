import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp, type Storage } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool, migrate } from '../src/db.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://streamlab:streamlab@localhost:5433/streamlab_test';

export const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../db/migrations',
);

export const fakeStorage: Storage = { ping: async () => true };

export async function resetSchema(pool: pg.Pool): Promise<void> {
  const { rows } = await pool.query<{ db: string }>('select current_database() as db');
  const db = rows[0]?.db ?? '';
  if (!db.endsWith('_test')) throw new Error(`refusing to reset non-test database "${db}"`);
  await pool.query('drop schema public cascade');
  await pool.query('create schema public');
}

export async function testApp(): Promise<{
  app: FastifyInstance;
  pool: pg.Pool;
  close: () => Promise<void>;
}> {
  const pool = createPool(TEST_DATABASE_URL);
  await resetSchema(pool);
  await migrate(pool, MIGRATIONS_DIR);
  const config = loadConfig({ DATABASE_URL: TEST_DATABASE_URL, INTERNAL_TOKEN: 'test-internal' });
  const app = await buildApp({ config, pool, storage: fakeStorage, logger: false });
  await app.ready();
  return {
    app,
    pool,
    close: async () => {
      await app.close();
      await pool.end().catch(() => undefined);
    },
  };
}
