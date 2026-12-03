import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { API_LOG, findResetLink, logLineCount, newClient, signup } from './helpers.js';

const PASSWORD = 'correct-horse-battery';

describe('auth', () => {
  it('signup sets a session cookie and me returns the user', async () => {
    const c = newClient();
    const { user } = await signup(c);
    expect(c.cookie('sl_session')).toBeTruthy();
    const me = await c.json<{ id: string; email: string }>('GET', '/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.id).toBe(user.id);
  });

  it('duplicate email is 409 conflict', async () => {
    const { email } = await signup(newClient());
    const res = await newClient().json<{ error: { code: string } }>('POST', '/api/auth/signup', {
      email,
      password: PASSWORD,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('conflict');
  });

  it('short password is 400 validation_error', async () => {
    const res = await newClient().json<{ error: { code: string } }>('POST', '/api/auth/signup', {
      email: `${randomUUID()}@example.com`,
      password: 'short',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('login with a wrong password is 401', async () => {
    const { email } = await signup(newClient());
    const res = await newClient().json('POST', '/api/auth/login', {
      email,
      password: 'wrong-password-1',
    });
    expect(res.status).toBe(401);
  });

  it('6th failed login for one account within 15 min is 429 rate_limited even with the right password', async () => {
    const { email } = await signup(newClient());
    for (let i = 0; i < 5; i++) {
      const res = await newClient().json('POST', '/api/auth/login', {
        email,
        password: 'wrong-password-1',
      });
      expect(res.status).toBe(401);
    }
    const res = await newClient().json<{ error: { code: string } }>('POST', '/api/auth/login', {
      email,
      password: PASSWORD,
    });
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('rate_limited');
  });

  it('11th auth request from one IP is 429', async () => {
    const c = newClient();
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await c.json('POST', '/api/auth/login', {
        email: `${randomUUID()}@example.com`,
        password: 'whatever-whatever',
      });
      codes.push(res.status);
    }
    expect(codes.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(codes[10]).toBe(429);
  });

  it('logout makes me 401', async () => {
    const c = newClient();
    await signup(c);
    expect((await c.json('POST', '/api/auth/logout')).status).toBe(204);
    expect((await c.json('GET', '/api/auth/me')).status).toBe(401);
    expect((await newClient().json('POST', '/api/auth/logout')).status).toBe(204);
  });

  it('viewer cannot POST /api/videos (403)', async () => {
    const c = newClient();
    await signup(c);
    const res = await c.json<{ error: { code: string } }>('POST', '/api/videos', { title: 'x' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
  });

  it.skipIf(!API_LOG && !process.env.CI)(
    'password reset link from the log sets a new password and old sessions stop working',
    async () => {
      // in CI a missing log must fail loudly instead of silently skipping
      if (!API_LOG) throw new Error('STREAMLAB_API_LOG must be set when CI is set');
      const first = newClient();
      const { email } = await signup(first);
      const mark = logLineCount();
      const req = await newClient().json('POST', '/api/auth/password-reset/request', { email });
      expect(req.status).toBe(202);
      let link: string | undefined;
      for (let i = 0; i < 20 && !link; i++) {
        link = findResetLink(mark);
        if (!link) await new Promise((r) => setTimeout(r, 100));
      }
      expect(link, 'reset_link not found in STREAMLAB_API_LOG').toBeTruthy();
      const token = new URL(link!).searchParams.get('token')!;
      const confirm = await newClient().json('POST', '/api/auth/password-reset/confirm', {
        token,
        password: 'a-brand-new-password',
      });
      expect(confirm.status).toBe(204);
      expect((await first.json('GET', '/api/auth/me')).status).toBe(401);
      const login = await newClient().json('POST', '/api/auth/login', {
        email,
        password: 'a-brand-new-password',
      });
      expect(login.status).toBe(200);
    },
  );
});
