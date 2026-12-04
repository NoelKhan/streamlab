import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/app.js';
import type { BucketName, Storage } from '../src/storage.js';
import { loadConfig } from '../src/config.js';
import { createPool, migrate } from '../src/db.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://streamlab:streamlab@localhost:5433/streamlab_test';

export const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../db/migrations',
);

export interface MemoryStorage extends Storage {
  objects: Map<string, number>;
  presigned: { bucket: BucketName; key: string; contentLength: number }[];
}

/** In-memory Storage: object sizes keyed `<bucket>/<key>`; tests add uploads by hand. */
export function createMemoryStorage(): MemoryStorage {
  const objects = new Map<string, number>();
  const presigned: MemoryStorage['presigned'] = [];
  return {
    objects,
    presigned,
    ping: async () => true,
    presignPut: async (bucket, key, contentLength) => {
      presigned.push({ bucket, key, contentLength });
      return { url: `http://storage.test/${bucket}/${key}?signed=1`, headers: {} };
    },
    head: async (bucket, key) => {
      const size = objects.get(`${bucket}/${key}`);
      return size === undefined ? null : { size };
    },
    putFile: async () => undefined,
    getToFile: async () => undefined,
    deletePrefix: async (bucket, prefix) => {
      for (const k of [...objects.keys()])
        if (k.startsWith(`${bucket}/${prefix}`)) objects.delete(k);
    },
    publicUrl: (key) => `http://storage.test/streamlab-media/${key}`,
  };
}

export const fakeStorage: Storage = createMemoryStorage();

export async function resetSchema(pool: pg.Pool): Promise<void> {
  const { rows } = await pool.query<{ db: string }>('select current_database() as db');
  const db = rows[0]?.db ?? '';
  if (!db.endsWith('_test')) throw new Error(`refusing to reset non-test database "${db}"`);
  await pool.query('drop schema public cascade');
  await pool.query('create schema public');
}

export async function testApp(
  storage: Storage = fakeStorage,
  env: NodeJS.ProcessEnv = {},
): Promise<{
  app: FastifyInstance;
  pool: pg.Pool;
  close: () => Promise<void>;
}> {
  const pool = createPool(TEST_DATABASE_URL);
  await resetSchema(pool);
  await migrate(pool, MIGRATIONS_DIR);
  const config = loadConfig({
    DATABASE_URL: TEST_DATABASE_URL,
    INTERNAL_TOKEN: 'test-internal',
    ...env,
  });
  const app = await buildApp({ config, pool, storage, logger: false });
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
