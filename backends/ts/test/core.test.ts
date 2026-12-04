import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createPool, migrate } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { MIGRATIONS_DIR, fakeStorage, TEST_DATABASE_URL, resetSchema, testApp } from './helpers.js';

describe('core', () => {
  let ctx: Awaited<ReturnType<typeof testApp>>;
  beforeAll(async () => {
    ctx = await testApp();
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('healthz returns ok', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('echoes and generates x-request-id', async () => {
    const a = await ctx.app.inject({
      method: 'GET',
      url: '/healthz',
      headers: { 'x-request-id': 'abc-123' },
    });
    expect(a.headers['x-request-id']).toBe('abc-123');
    const b = await ctx.app.inject({ method: 'GET', url: '/healthz' });
    expect(b.headers['x-request-id']).toBeTruthy();
  });

  it('readyz returns 200 when db and storage are up', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', db: true, storage: true });
  });

  it('metrics exposes http_requests_total', async () => {
    await ctx.app.inject({ method: 'GET', url: '/healthz' });
    const res = await ctx.app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('http_requests_total');
  });

  it('unknown route returns the error shape with code not_found', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('not_found');
    expect(typeof res.json().error.message).toBe('string');
  });

  it('POST from a foreign Origin is 403 forbidden', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/anything',
      headers: { origin: 'http://evil.example' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('forbidden');
  });

  it('origin check matches the /api segment only', async () => {
    const foreign = { origin: 'http://evil.example' };
    const a = await ctx.app.inject({ method: 'POST', url: '/api?x=1', headers: foreign });
    expect(a.statusCode).toBe(403);
    const b = await ctx.app.inject({ method: 'POST', url: '/apix', headers: foreign });
    expect(b.statusCode).toBe(404);
  });

  it('POST from an allowed Origin passes the origin check', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/anything',
      headers: { origin: 'http://localhost:3000' },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('readyz with a closed pool', () => {
  it('returns 503 with db:false when the pool is closed', async () => {
    const { app, pool, close } = await testApp();
    await pool.end();
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(503);
    expect(res.json().db).toBe(false);
    await close();
  });
});

describe('db resilience', () => {
  it('readyz returns 503 within 3s when postgres is unreachable', async () => {
    const { close } = await testApp();
    const dead = createPool('postgresql://streamlab:streamlab@127.0.0.1:1/none');
    const app2 = await buildApp({
      config: loadConfig({ DATABASE_URL: 'postgresql://x' }),
      pool: dead,
      storage: fakeStorage,
      logger: false,
    });
    const started = Date.now();
    const res = await app2.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(503);
    expect(res.json().db).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
    await app2.close();
    await dead.end();
    await close();
  });

  it('createPool registers an error handler on the pool', () => {
    const logged: string[] = [];
    const pool = createPool(TEST_DATABASE_URL, (msg) => logged.push(msg));
    expect(pool.listenerCount('error')).toBeGreaterThan(0);
    pool.emit('error', new Error('boom'));
    expect(logged).toHaveLength(1);
    return pool.end();
  });

  it('resetSchema refuses a non-test database', async () => {
    const pool = createPool(TEST_DATABASE_URL.replace(/streamlab_test$/, 'streamlab'));
    await expect(resetSchema(pool)).rejects.toThrow(/refusing/);
    await pool.end();
  });
});

describe('migrate', () => {
  it('migrate twice applies each migration once', async () => {
    const pool = createPool(TEST_DATABASE_URL);
    try {
      await resetSchema(pool);
      expect(await migrate(pool, MIGRATIONS_DIR)).toEqual([
        '0001_init',
        '0002_live_session_finalized',
      ]);
      expect(await migrate(pool, MIGRATIONS_DIR)).toEqual([]);
      const { rows } = await pool.query('select version from schema_migrations');
      expect(rows).toHaveLength(2);
    } finally {
      await pool.end();
    }
  });
});

describe('loadConfig', () => {
  it('throws without DATABASE_URL', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });
  it('defaults internalToken to the compose default', () => {
    expect(loadConfig({ DATABASE_URL: 'postgresql://x' }).internalToken).toBe('dev-internal-token');
  });
  it('applies defaults', () => {
    const c = loadConfig({ DATABASE_URL: 'postgresql://x' });
    expect(c.port).toBe(8080);
    expect(c.s3.uploadsBucket).toBe('streamlab-uploads');
    expect(c.s3.mediaBucket).toBe('streamlab-media');
    expect(c.s3.region).toBe('us-east-1');
    expect(c.allowedOrigins).toEqual(['http://localhost:3000']);
    expect(c.cookieSecure).toBe(false);
    expect(c.workerMetricsHost).toBe('127.0.0.1');
    expect(c.trustProxy).toEqual(['127.0.0.1', '::1']);
  });
  it('reads TRUST_PROXY as a comma-separated list', () => {
    const c = loadConfig({
      DATABASE_URL: 'postgresql://x',
      TRUST_PROXY: '172.16.0.0/12, 10.0.0.0/8',
    });
    expect(c.trustProxy).toEqual(['172.16.0.0/12', '10.0.0.0/8']);
  });
  it('lets the worker metrics host be set for containers', () => {
    const c = loadConfig({ DATABASE_URL: 'postgresql://x', WORKER_METRICS_HOST: '0.0.0.0' });
    expect(c.workerMetricsHost).toBe('0.0.0.0');
  });
});
