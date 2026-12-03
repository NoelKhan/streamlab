import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { z } from 'zod';
import { errors } from '../errors.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { hit, unhit } from './rate-limit.js';
import {
  SESSION_COOKIE,
  SESSION_TTL_S,
  createSession,
  deleteSession,
  getSessionUser,
  newToken,
  sha256,
  type Role,
  type User,
} from './sessions.js';

const AUTH_IP_LIMIT = 10;
const LOGIN_FAIL_LIMIT = 5;
const RESET_TTL_S = 60 * 60;
// verified against when the email is unknown, so timing does not reveal which emails exist
const DUMMY_HASH_PROMISE = hashPassword('streamlab-dummy-password');

declare module 'fastify' {
  interface FastifyRequest {
    user: User | null;
  }
  interface FastifyInstance {
    requireUser(req: FastifyRequest): User;
    requireRole(...roles: Role[]): (req: FastifyRequest) => Promise<void>;
    requireOwner(req: FastifyRequest, ownerId: string): User;
  }
}

/**
 * Cookie parsing, the `request.user` preHandler and the guard decorators. Applied to the root
 * instance (not an encapsulated plugin) so every feature route can use them.
 */
export async function registerAuthSupport(app: FastifyInstance): Promise<void> {
  await app.register(fastifyCookie);
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (req) => {
    const token = req.cookies[SESSION_COOKIE];
    if (!token) return; // no cookie, no db query
    req.user = await getSessionUser(app.pool, token);
  });

  const requireUser = (req: FastifyRequest): User => {
    if (!req.user) throw errors.unauthorized();
    return req.user;
  };
  app.decorate('requireUser', requireUser);
  // preHandler factory: 401 when signed out, 403 when the role does not match
  app.decorate('requireRole', (...roles: Role[]) => async (req: FastifyRequest): Promise<void> => {
    const user = requireUser(req);
    if (!roles.includes(user.role)) throw errors.forbidden();
  });
  // called inside handlers once the row is loaded; admins pass. Non-owners get 404, never 403,
  // so resource existence is not revealed (contract rule R7)
  app.decorate('requireOwner', (req: FastifyRequest, ownerId: string): User => {
    const user = requireUser(req);
    if (user.role !== 'admin' && user.id !== ownerId) throw errors.notFound();
    return user;
  });
}

const email = z.string().email();
const password = z
  .string()
  .min(10, 'password must be at least 10 characters')
  .max(256, 'password must be at most 256 characters');

const signupBody = z
  .object({ email, password, role: z.enum(['viewer', 'creator']).default('viewer') })
  .strict();
const loginBody = z.object({ email, password: z.string().max(256) }).strict();
const resetRequestBody = z.object({ email }).strict();
const resetConfirmBody = z.object({ token: z.string(), password }).strict();

function setSessionCookie(app: FastifyInstance, reply: FastifyReply, token: string): void {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: app.config.cookieSecure,
    maxAge: SESSION_TTL_S,
  });
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string }).code === '23505';
}

const USER_COLUMNS = 'id, email::text as email, role, created_at';

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const { pool } = app;

  async function ipLimit(req: FastifyRequest): Promise<void> {
    if (!(await hit(pool, `auth-ip:${req.ip}`, AUTH_IP_LIMIT))) throw errors.rateLimited();
  }
  const limited = { preHandler: ipLimit };

  app.post('/api/auth/signup', limited, async (req, reply) => {
    const body = signupBody.parse(req.body);
    let user: User;
    try {
      const { rows } = await pool.query<User>(
        `insert into users (email, password_hash, role) values ($1, $2, $3)
         returning ${USER_COLUMNS}`,
        [body.email, await hashPassword(body.password), body.role],
      );
      user = rows[0]!;
    } catch (err) {
      if (isUniqueViolation(err)) throw errors.conflict('email already registered');
      throw err;
    }
    setSessionCookie(app, reply, await createSession(pool, user.id));
    return reply.status(201).send(user);
  });

  app.post('/api/auth/login', limited, async (req, reply) => {
    const body = loginBody.parse(req.body);
    const failKey = `login-fail:${body.email.toLowerCase()}`;
    // reserve an attempt atomically before the slow verify, so concurrent guesses cannot all
    // slip under the limit; a successful login gives the slot back
    if (!(await hit(pool, failKey, LOGIN_FAIL_LIMIT))) throw errors.rateLimited();

    const { rows } = await pool.query<User & { password_hash: string }>(
      `select ${USER_COLUMNS}, password_hash from users where email = $1`,
      [body.email],
    );
    const found = rows[0];
    const ok = await verifyPassword(
      found?.password_hash ?? (await DUMMY_HASH_PROMISE),
      body.password,
    );
    if (!found || !ok) throw errors.unauthorized('invalid email or password');
    await unhit(pool, failKey);
    const user: User = {
      id: found.id,
      email: found.email,
      role: found.role,
      created_at: found.created_at,
    };
    setSessionCookie(app, reply, await createSession(pool, user.id));
    return user;
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) {
      try {
        await deleteSession(pool, token);
      } catch (err) {
        req.log.error({ err }, 'failed to delete session on logout');
      }
    }
    reply.clearCookie(SESSION_COOKIE, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: app.config.cookieSecure,
    });
    return reply.status(204).send();
  });

  app.get('/api/auth/me', async (req) => app.requireUser(req));

  app.post('/api/auth/password-reset/request', limited, async (req, reply) => {
    const body = resetRequestBody.parse(req.body);
    const { rows } = await pool.query<{ id: string }>('select id from users where email = $1', [
      body.email,
    ]);
    const user = rows[0];
    if (user) {
      const token = newToken();
      await pool.query(
        `insert into password_resets (token_hash, user_id, expires_at)
         values ($1, $2, now() + make_interval(secs => $3))`,
        [sha256(token), user.id, RESET_TTL_S],
      );
      const base = app.config.allowedOrigins[0] ?? 'http://localhost:3000';
      // no email is sent; the link is the delivery channel (contract tests read it from the log)
      req.log.info(
        { reset_link: `${base}/reset-password?token=${token}` },
        'password reset requested',
      );
    }
    return reply.status(202).send();
  });

  app.post('/api/auth/password-reset/confirm', limited, async (req, reply) => {
    const body = resetConfirmBody.parse(req.body);
    const newHash = await hashPassword(body.password);
    const client = await pool.connect();
    try {
      await client.query('begin');
      const used = await client.query<{ user_id: string }>(
        `update password_resets set used_at = now()
          where token_hash = $1 and used_at is null and expires_at > now()
          returning user_id`,
        [sha256(body.token)],
      );
      const userId = used.rows[0]?.user_id;
      if (!userId) {
        await client.query('rollback');
        throw errors.validation('reset token is invalid, expired or already used');
      }
      await client.query('update users set password_hash = $1 where id = $2', [newHash, userId]);
      await client.query('delete from sessions where user_id = $1', [userId]);
      await client.query(
        'update password_resets set used_at = now() where user_id = $1 and used_at is null',
        [userId],
      );
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return reply.status(204).send();
  });

  // placeholder: the real video routes arrive in a later task. It exists so the role guard
  // (viewer 403) is exercisable end to end now.
  app.post('/api/videos', { preHandler: app.requireRole('creator', 'admin') }, async () => {
    throw errors.notFound('video creation is not implemented yet');
  });
}
