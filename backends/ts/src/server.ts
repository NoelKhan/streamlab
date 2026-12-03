import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp, type Storage } from './app.js';
import { loadConfig } from './config.js';
import { createPool, migrate } from './db.js';

const migrationsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../db/migrations',
);

// placeholder until the real object storage lands
const storage: Storage = { ping: async () => true };

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const pool = createPool(config.databaseUrl);
  await migrate(pool, migrationsDir);
  const app = await buildApp({ config, pool, storage });

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const timer = setTimeout(() => process.exit(1), 10_000);
    timer.unref();
    try {
      await app.close();
    } catch (err) {
      console.error('error closing app', err);
    } finally {
      await pool.end().catch((err: unknown) => console.error('error closing pool', err));
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());

  await app.listen({ port: config.port, host: '0.0.0.0' });
}

main().catch((err: unknown) => {
  console.error('startup failed', err);
  process.exit(1);
});
