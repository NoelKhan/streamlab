import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp, type Storage } from './app.js';
import { loadConfig } from './config.js';
import { createPool, migrate } from './db.js';

const config = loadConfig(process.env);
const pool = createPool(config.databaseUrl);
const migrationsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../db/migrations',
);

// placeholder until the real object storage lands
const storage: Storage = { ping: async () => true };

await migrate(pool, migrationsDir);
const app = await buildApp({ config, pool, storage });

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.port, host: '0.0.0.0' });
