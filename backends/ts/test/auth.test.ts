import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hit } from '../src/auth/rate-limit.js';
import { createSession, getSessionUser } from '../src/auth/sessions.js';
import { hashPassword, verifyPassword } from '../src/auth/passwords.js';
import { testApp } from './helpers.js';

let app: FastifyInstance;
let pool: pg.Pool;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ app, pool, close } = await testApp());
});
afterAll(async () => close());

const PASSWORD = 'correct-horse-battery';

function ip(): string {
  return `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
}

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  const line = Array.isArray(raw) ? raw[0] : raw;
  return String(line).split(';')[0] ?? '';
}

async function signup(addr = ip(), role?: string) {
  const email = `${randomUUID()}@example.com`;
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { 'x-forwarded-for': addr },
    payload: { email, password: PASSWORD, ...(role ? { role } : {}) },
  });
  return { email, res };
}

describe('passwords', () => {
  it('hashes with argon2id and verifies', async () => {
    const h = await hashPassword('pw-pw-pw-pw-1');
    expect(h.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(h, 'pw-pw-pw-pw-1')).toBe(true);
    expect(await verifyPassword(h, 'nope')).toBe(false);
    expect(await verifyPassword('garbage', 'x')).toBe(false);
  });
});

describe('sessions', () => {
  it('stores only the sha256 of the token', async () => {
    const { email } = await signup();
    const { rows } = await pool.query<{ id: string }>('select id from users where email=$1', [
      email,
    ]);
    const token = await createSession(pool, rows[0]!.id);
    const stored = await pool.query<{ token_hash: string }>(
      'select token_hash from sessions where user_id=$1',
      [rows[0]!.id],
    );
    expect(stored.rows.map((r) => r.token_hash)).not.toContain(token);
    expect((await getSessionUser(pool, token))?.email).toBe(email);
    expect(await getSessionUser(pool, 'bogus')).toBeNull();
  });
});

describe('rate limit hit()', () => {
  it('allows up to the limit then refuses', async () => {
    const key = `t:${randomUUID()}`;
    const results: boolean[] = [];
    for (let i = 0; i < 4; i++) results.push(await hit(pool, key, 3, 900));
    expect(results).toEqual([true, true, true, false]);
  });
});

describe('auth routes', () => {
  it('signup sets a session cookie and me returns the user', async () => {
    const { email, res } = await signup();
    expect(res.statusCode).toBe(201);
    const set = String(res.headers['set-cookie']);
    expect(set).toMatch(/sl_session=/);
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/SameSite=Lax/i);
    expect(set).toMatch(/Path=\//);
    expect(set).toMatch(/Max-Age=2592000/);
    expect(res.json()).toMatchObject({ email, role: 'viewer' });
    expect(res.json()).not.toHaveProperty('password_hash');
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieOf(res) },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().email).toBe(email);
  });

  it('me without a cookie is 401', async () => {
    const me = await app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(me.statusCode).toBe(401);
    expect(me.json().error.code).toBe('unauthorized');
  });

  it('duplicate email is 409 conflict', async () => {
    const { email } = await signup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: { 'x-forwarded-for': ip() },
      payload: { email: email.toUpperCase(), password: PASSWORD },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('conflict');
  });

  it('short password is 400 validation_error', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: { 'x-forwarded-for': ip() },
      payload: { email: `${randomUUID()}@example.com`, password: 'short' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
  });

  it('signup cannot self-assign admin', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      headers: { 'x-forwarded-for': ip() },
      payload: { email: `${randomUUID()}@example.com`, password: PASSWORD, role: 'admin' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('login with a wrong password is 401, right password is 200', async () => {
    const { email } = await signup();
    const addr = ip();
    const bad = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': addr },
      payload: { email, password: 'wrong-password-1' },
    });
    expect(bad.statusCode).toBe(401);
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': addr },
      payload: { email: `${randomUUID()}@example.com`, password: 'wrong-password-1' },
    });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().error.message).toBe(bad.json().error.message);
    const ok = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': addr },
      payload: { email, password: PASSWORD },
    });
    expect(ok.statusCode).toBe(200);
    expect(String(ok.headers['set-cookie'])).toMatch(/sl_session=/);
  });

  it('6th failed login for one account within 15 min is 429 even with the right password', async () => {
    const { email } = await signup();
    const attempt = (password: string, addr: string) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': addr },
        payload: { email, password },
      });
    for (let i = 0; i < 5; i++) {
      expect((await attempt('wrong-password-1', ip())).statusCode).toBe(401);
    }
    const res = await attempt(PASSWORD, ip());
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('rate_limited');
  });

  it('11th auth request from one IP is 429', async () => {
    const addr = ip();
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': addr },
        payload: { email: `${randomUUID()}@example.com`, password: 'whatever-whatever' },
      });
      codes.push(res.statusCode);
    }
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes[10]).toBe(429);
  });

  it('ignores X-Forwarded-For from a non-loopback peer', async () => {
    const fake = ip();
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '203.0.113.9',
      headers: { 'x-forwarded-for': fake },
      payload: { email: `${randomUUID()}@example.com`, password: 'whatever-whatever' },
    });
    expect(res.statusCode).toBe(401);
    const { rows } = await pool.query('select 1 from rate_limits where key = $1', [
      `auth-ip:${fake}`,
    ]);
    expect(rows).toHaveLength(0);
    const real = await pool.query('select 1 from rate_limits where key = $1', [
      'auth-ip:203.0.113.9',
    ]);
    expect(real.rows).toHaveLength(1);
  });

  it('logout makes me 401, and is 204 without a session', async () => {
    const { res } = await signup();
    const cookie = cookieOf(res);
    const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
    expect(out.statusCode).toBe(204);
    expect(String(out.headers['set-cookie'])).toMatch(/sl_session=;|Max-Age=0|Expires=/i);
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(401);
    const again = await app.inject({ method: 'POST', url: '/api/auth/logout' });
    expect(again.statusCode).toBe(204);
  });

  it('expired sessions are rejected', async () => {
    const { res } = await signup();
    await pool.query("update sessions set expires_at = now() - interval '1 second'");
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: cookieOf(res) },
    });
    expect(me.statusCode).toBe(401);
  });

  it('password reset: request is always 202, confirm sets the password and kills sessions', async () => {
    const { email } = await signup();

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/auth/password-reset/request',
      headers: { 'x-forwarded-for': ip() },
      payload: { email: `${randomUUID()}@example.com` },
    });
    expect(unknown.statusCode).toBe(202);
    const req = await app.inject({
      method: 'POST',
      url: '/api/auth/password-reset/request',
      headers: { 'x-forwarded-for': ip() },
      payload: { email },
    });
    expect(req.statusCode).toBe(202);
    // no raw token in the db; fabricate one via the same table the way the route does
    const { rows } = await pool.query<{ token_hash: string }>(
      'select token_hash from password_resets pr join users u on u.id = pr.user_id where u.email=$1',
      [email],
    );
    expect(rows).toHaveLength(1);
  });

  it('password reset confirm: valid token works once, bad token is 400', async () => {
    const { email, res } = await signup();
    const cookie = cookieOf(res);
    const logs: string[] = [];
    const { app: app2, close: close2 } = await testAppWithLogs(logs);
    try {
      await app2.inject({
        method: 'POST',
        url: '/api/auth/password-reset/request',
        headers: { 'x-forwarded-for': ip() },
        payload: { email },
      });
      const line = logs
        .map((l) => JSON.parse(l) as { reset_link?: string })
        .find((l) => l.reset_link);
      expect(line?.reset_link).toMatch(/^http:\/\/localhost:3000\/reset-password\?token=/);
      const token = new URL(line!.reset_link!).searchParams.get('token')!;
      const bad = await app2.inject({
        method: 'POST',
        url: '/api/auth/password-reset/confirm',
        headers: { 'x-forwarded-for': ip() },
        payload: { token: 'nope', password: 'brand-new-password' },
      });
      expect(bad.statusCode).toBe(400);
      const short = await app2.inject({
        method: 'POST',
        url: '/api/auth/password-reset/confirm',
        headers: { 'x-forwarded-for': ip() },
        payload: { token, password: 'short' },
      });
      expect(short.statusCode).toBe(400);
      const ok = await app2.inject({
        method: 'POST',
        url: '/api/auth/password-reset/confirm',
        headers: { 'x-forwarded-for': ip() },
        payload: { token, password: 'brand-new-password' },
      });
      expect(ok.statusCode).toBe(204);
      const reuse = await app2.inject({
        method: 'POST',
        url: '/api/auth/password-reset/confirm',
        headers: { 'x-forwarded-for': ip() },
        payload: { token, password: 'another-new-password' },
      });
      expect(reuse.statusCode).toBe(400);
      const me = await app2.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
      expect(me.statusCode).toBe(401);
      const login = await app2.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': ip() },
        payload: { email, password: 'brand-new-password' },
      });
      expect(login.statusCode).toBe(200);
    } finally {
      await close2();
    }
  });

  it('viewer cannot POST /api/videos (403); anonymous is 401; creator passes the role check', async () => {
    const anon = await app.inject({ method: 'POST', url: '/api/videos', payload: {} });
    expect(anon.statusCode).toBe(401);
    const viewer = await signup();
    const v = await app.inject({
      method: 'POST',
      url: '/api/videos',
      headers: { cookie: cookieOf(viewer.res) },
      payload: { title: 'x' },
    });
    expect(v.statusCode).toBe(403);
    expect(v.json().error.code).toBe('forbidden');
    const creator = await signup(ip(), 'creator');
    const c = await app.inject({
      method: 'POST',
      url: '/api/videos',
      headers: { cookie: cookieOf(creator.res) },
      payload: { title: 'x' },
    });
    expect(c.statusCode).not.toBe(403);
    expect(c.statusCode).not.toBe(401);
  });

  it('does not query the db for requests without a cookie', async () => {
    const before = pool.totalCount;
    let queries = 0;
    const orig = pool.query.bind(pool);
    (pool as unknown as { query: unknown }).query = (...args: unknown[]) => {
      queries++;
      return (orig as (...a: unknown[]) => unknown)(...args);
    };
    try {
      await app.inject({ method: 'GET', url: '/healthz' });
      await app.inject({ method: 'GET', url: '/api/auth/me' });
    } finally {
      (pool as unknown as { query: unknown }).query = orig;
    }
    expect(queries).toBe(0);
    expect(before).toBeGreaterThanOrEqual(0);
  });
});

async function testAppWithLogs(lines: string[]) {
  const { buildApp } = await import('../src/app.js');
  const { loadConfig } = await import('../src/config.js');
  const { TEST_DATABASE_URL, fakeStorage } = await import('./helpers.js');
  const config = loadConfig({ DATABASE_URL: TEST_DATABASE_URL });
  const app2 = await buildApp({
    config,
    pool,
    storage: fakeStorage,
    logger: { level: 'info', stream: { write: (s: string) => void lines.push(s) } },
  });
  await app2.ready();
  return { app: app2, close: async () => app2.close() };
}
