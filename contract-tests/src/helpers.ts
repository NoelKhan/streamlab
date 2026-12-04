import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';

export const BASE_URL = (process.env.STREAMLAB_API ?? 'http://localhost:8080').replace(/\/$/, '');

export interface ApiResponse<T = unknown> {
  status: number;
  headers: Headers;
  body: T;
}

/** An HTTP client with its own cookie jar. Tests only ever talk HTTP, never the database. */
export class Client {
  private jar = new Map<string, string>();

  constructor(public readonly forwardedFor: string = randomIp()) {}

  cookie(name: string): string | undefined {
    return this.jar.get(name);
  }

  async api<T = unknown>(path: string, init: RequestInit = {}): Promise<ApiResponse<T>> {
    const headers = new Headers(init.headers);
    if (this.jar.size > 0) {
      headers.set('cookie', [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '));
    }
    if (init.body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    if (!headers.has('x-forwarded-for')) headers.set('x-forwarded-for', this.forwardedFor);
    const res = await fetch(`${BASE_URL}${path}`, { ...init, headers, redirect: 'manual' });
    for (const line of res.headers.getSetCookie()) {
      const [pair = '', ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === '';
      if (expired) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    const text = await res.text();
    let body: unknown = text;
    if (text && (res.headers.get('content-type') ?? '').includes('json')) {
      body = JSON.parse(text);
    }
    return { status: res.status, headers: res.headers, body: body as T };
  }

  json<T = unknown>(method: string, path: string, data?: unknown): Promise<ApiResponse<T>> {
    return this.api<T>(path, {
      method,
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
  }
}

/** Unique per client so rate-limit tests do not share the per-IP window (loopback proxy is trusted). */
function randomIp(): string {
  const n = () => 1 + Math.floor(Math.random() * 253);
  return `10.${n()}.${n()}.${n()}`;
}

export function newClient(): Client {
  return new Client();
}

export function api<T = unknown>(path: string, init?: RequestInit): Promise<ApiResponse<T>> {
  return newClient().api<T>(path, init);
}

export interface TestUser {
  id: string;
  email: string;
  role: string;
  created_at: string;
}

export async function signup(
  client: Client,
  role: 'viewer' | 'creator' = 'viewer',
): Promise<{ email: string; password: string; user: TestUser }> {
  const email = `${randomUUID()}@example.com`;
  const password = 'correct-horse-battery';
  const res = await client.json<TestUser>('POST', '/api/auth/signup', { email, password, role });
  if (res.status !== 201)
    throw new Error(`signup failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { email, password, user: res.body };
}

/** Set STREAMLAB_API_LOG to the file the backend's log is redirected to. */
export const API_LOG = process.env.STREAMLAB_API_LOG;

/** Finds the most recent logged `reset_link` for this email-triggered request by token search. */
export function findResetLink(since: number): string | undefined {
  if (!API_LOG) return undefined;
  const lines = readFileSync(API_LOG, 'utf8').split('\n').slice(since);
  for (const line of lines.reverse()) {
    const at = line.indexOf('"reset_link"');
    if (at < 0) continue;
    try {
      const parsed = JSON.parse(line.slice(line.indexOf('{'))) as { reset_link?: string };
      if (parsed.reset_link) return parsed.reset_link;
    } catch {
      // not a json log line
    }
  }
  return undefined;
}

export function logLineCount(): number {
  return API_LOG ? readFileSync(API_LOG, 'utf8').split('\n').length : 0;
}

/**
 * Optional database access for tests that need state the HTTP API cannot produce yet (a `ready`
 * video, before the transcoder exists). Set STREAMLAB_DB_URL to the backend's database; those
 * tests are skipped without it, except in CI where a missing value fails loudly.
 */
export const DB_URL = process.env.STREAMLAB_DB_URL;

export async function sql<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  if (!DB_URL) throw new Error('STREAMLAB_DB_URL must be set for this test');
  const client = new pg.Client({ connectionString: DB_URL });
  await client.connect();
  try {
    return (await client.query<T>(text, params)).rows;
  } finally {
    await client.end();
  }
}
