// Drops and recreates one database on the local streamlab Postgres, then applies the migrations.
// Run from backends/ts so `tsx` resolves:  node --import tsx ../../ci/db-reset.mjs <db> [--explicit] [--no-migrate]
// --ensure only creates the database when missing (no drop, no migration).
// Refuses the dev database `streamlab` unless --explicit is given (make passes it only for `DB=streamlab`).
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const name = args.find((a) => !a.startsWith('--'));
const explicit = args.includes('--explicit');
const migrate = !args.includes('--no-migrate');
const ensureOnly = args.includes('--ensure');

if (!name || !/^[a-z][a-z0-9_]*$/.test(name)) {
  console.error('usage: db-reset.mjs <database> [--explicit] [--no-migrate | --ensure]  (lowercase letters, digits, _)');
  process.exit(2);
}
if (name === 'streamlab' && !explicit) {
  console.error('refusing to reset the dev database "streamlab": pass DB=streamlab explicitly if you mean it');
  process.exit(2);
}

const admin = process.env.STREAMLAB_PG_URL ?? 'postgresql://streamlab:streamlab@localhost:5433/postgres';
const require = createRequire(path.join(root, 'backends/ts/package.json'));
const pg = require('pg');

const client = new pg.Client({ connectionString: admin });
await client.connect();
try {
  if (ensureOnly) {
    const found = await client.query('select 1 from pg_database where datname = $1', [name]);
    if (found.rowCount === 0) await client.query(`create database ${name} owner streamlab`);
    console.log(`${name}: exists`);
    process.exit(0);
  }
  await client.query(`drop database if exists ${name} with (force)`);
  await client.query(`create database ${name} owner streamlab`);
} finally {
  await client.end();
}

if (migrate) {
  const { createPool, migrate: applyMigrations } = await import(
    pathToFileURL(path.join(root, 'backends/ts/src/db.ts')).href
  );
  const url = new URL(admin);
  url.pathname = `/${name}`;
  const pool = createPool(url.toString());
  try {
    const applied = await applyMigrations(pool, path.join(root, 'db/migrations'));
    console.log(`${name}: recreated, ${applied.length} migration(s) applied`);
  } finally {
    await pool.end();
  }
} else {
  console.log(`${name}: recreated`);
}
