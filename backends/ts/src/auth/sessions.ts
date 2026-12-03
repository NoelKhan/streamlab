import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';

export type Role = 'viewer' | 'creator' | 'admin';

export interface User {
  id: string;
  email: string;
  role: Role;
  created_at: string;
}

export const SESSION_COOKIE = 'sl_session';
export const SESSION_TTL_S = 30 * 24 * 60 * 60;

export function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Creates a session and returns the raw token; only its sha256 is stored. */
export async function createSession(pool: pg.Pool, userId: string): Promise<string> {
  const token = newToken();
  await pool.query(
    `insert into sessions (token_hash, user_id, expires_at)
     values ($1, $2, now() + make_interval(secs => $3))`,
    [sha256(token), userId, SESSION_TTL_S],
  );
  return token;
}

export async function getSessionUser(pool: pg.Pool, rawToken: string): Promise<User | null> {
  const { rows } = await pool.query<User>(
    `select u.id, u.email::text as email, u.role, u.created_at
       from sessions s join users u on u.id = s.user_id
      where s.token_hash = $1 and s.expires_at > now()`,
    [sha256(rawToken)],
  );
  return rows[0] ?? null;
}

export async function deleteSession(pool: pg.Pool, rawToken: string): Promise<void> {
  await pool.query('delete from sessions where token_hash = $1', [sha256(rawToken)]);
}

export async function deleteUserSessions(pool: pg.Pool, userId: string): Promise<void> {
  await pool.query('delete from sessions where user_id = $1', [userId]);
}
