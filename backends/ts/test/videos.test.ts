import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '../src/auth/sessions.js';
import { decodeCursor, encodeCursor, escapeLike } from '../src/videos/repo.js';
import { canView } from '../src/videos/visibility.js';
import { createMemoryStorage, testApp, type MemoryStorage } from './helpers.js';

let app: FastifyInstance;
let pool: pg.Pool;
let close: () => Promise<void>;
const storage: MemoryStorage = createMemoryStorage();

beforeAll(async () => {
  ({ app, pool, close } = await testApp(storage));
});
afterAll(async () => close());

function ip(): string {
  const n = () => 1 + Math.floor(Math.random() * 253);
  return `10.${n()}.${n()}.${n()}`;
}

interface Account {
  id: string;
  cookie: string;
}

async function account(role: 'viewer' | 'creator' | 'admin' = 'creator'): Promise<Account> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/signup',
    headers: { 'x-forwarded-for': ip() },
    payload: {
      email: `${randomUUID()}@example.com`,
      password: 'correct-horse-battery',
      role: role === 'viewer' ? 'viewer' : 'creator',
    },
  });
  const id = (res.json() as { id: string }).id;
  if (role === 'admin') await pool.query(`update users set role = 'admin' where id = $1`, [id]);
  const raw = res.headers['set-cookie'];
  return { id, cookie: String(Array.isArray(raw) ? raw[0] : raw).split(';')[0] ?? '' };
}

function call(method: string, url: string, who?: Account, payload?: unknown) {
  return app.inject({
    method: method as 'GET',
    url,
    headers: who ? { cookie: who.cookie } : {},
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
}

async function createVideo(who: Account, extra: Record<string, unknown> = {}) {
  const res = await call('POST', '/api/videos', who, {
    title: 'a video',
    size_bytes: 1000,
    ...extra,
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { video: { id: string; status: string }; upload: { url: string } };
}

async function seedReady(ownerId: string, n: number, over: Record<string, unknown> = {}) {
  for (let i = 0; i < n; i++) {
    await pool.query(
      `insert into videos (owner_id, title, visibility, status, tags, published_at, created_at)
       values ($1, $2, $3, 'ready', $4, now(), now() - make_interval(secs => $5))`,
      [
        ownerId,
        (over.title as string | undefined) ?? `seed ${i}`,
        over.visibility ?? 'public',
        over.tags ?? [],
        i,
      ],
    );
  }
}

describe('canView', () => {
  const user = (id: string, role: User['role']): User => ({
    id,
    role,
    email: 'x@example.com',
    created_at: '',
  });
  const video = (status: 'draft' | 'ready', visibility: 'private' | 'unlisted' | 'public') => ({
    owner_id: 'owner',
    status,
    visibility,
  });

  it('owner and admin always; others only ready public or unlisted', () => {
    expect(canView(video('draft', 'private'), user('owner', 'creator'))).toBe(true);
    expect(canView(video('draft', 'private'), user('other', 'admin'))).toBe(true);
    expect(canView(video('draft', 'private'), user('other', 'viewer'))).toBe(false);
    expect(canView(video('ready', 'private'), null)).toBe(false);
    expect(canView(video('draft', 'public'), null)).toBe(false);
    expect(canView(video('ready', 'public'), null)).toBe(true);
    expect(canView(video('ready', 'unlisted'), null)).toBe(true);
  });
});

describe('cursor and search helpers', () => {
  it('round-trips and rejects junk', () => {
    const id = randomUUID();
    const raw = '2026-12-04 10:00:00.123456+00';
    expect(decodeCursor(encodeCursor({ created_at_raw: raw, id }))).toEqual({
      createdAt: raw,
      id,
    });
    for (const bad of ['', '!!', 'bm90LWEtY3Vyc29y', Buffer.from('x|y').toString('base64url')]) {
      expect(() => decodeCursor(bad)).toThrow();
    }
  });

  it('escapes like wildcards', () => {
    expect(escapeLike('50%_a\\b')).toBe('50\\%\\_a\\\\b');
  });
});

describe('POST /api/videos', () => {
  it('creator gets a draft and a presigned PUT for the source key', async () => {
    const creator = await account();
    const { video, upload } = await createVideo(creator, { tags: ['Cats', 'cats', 'DOGS'] });
    expect(video.status).toBe('draft');
    expect(upload).toMatchObject({ method: 'PUT', headers: {} });
    const row = await pool.query<{ source_key: string; tags: string[]; owner_id: string }>(
      'select source_key, tags, owner_id from videos where id = $1',
      [video.id],
    );
    expect(row.rows[0]).toEqual({
      source_key: `${video.id}/source`,
      tags: ['cats', 'dogs'],
      owner_id: creator.id,
    });
    expect(storage.presigned.at(-1)).toEqual({
      bucket: 'uploads',
      key: `${video.id}/source`,
      contentLength: 1000,
    });
  });

  it('401 signed out, 403 viewer, 400 bad body; size over 2 GB is 400', async () => {
    expect((await call('POST', '/api/videos', undefined, {})).statusCode).toBe(401);
    expect((await call('POST', '/api/videos', await account('viewer'), {})).statusCode).toBe(403);
    const creator = await account();
    const bad = [
      { title: 'x' },
      { title: '', size_bytes: 5 },
      { title: 'x', size_bytes: 0 },
      { title: 'x', size_bytes: 2 * 1024 ** 3 + 1 },
      { title: 'x', size_bytes: 1.5 },
      { title: 'x', size_bytes: 5, extra: true },
      { title: 'x', size_bytes: 5, visibility: 'secret' },
    ];
    for (const payload of bad) {
      const res = await call('POST', '/api/videos', creator, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
    expect(
      (await call('POST', '/api/videos', creator, { title: 'x', size_bytes: 2 * 1024 ** 3 }))
        .statusCode,
    ).toBe(201);
  });
});

describe('upload-complete', () => {
  it('needs the object, then queues a transcode and moves to uploaded; twice is 409', async () => {
    const creator = await account();
    const { video } = await createVideo(creator);
    const url = `/api/videos/${video.id}/upload-complete`;

    const missing = await call('POST', url, creator);
    expect(missing.statusCode).toBe(400);
    expect(
      (await pool.query("select 1 from jobs where payload->>'video_id' = $1", [video.id])).rowCount,
    ).toBe(0);

    storage.objects.set(`uploads/${video.id}/source`, 1000);
    expect((await call('POST', url, creator)).statusCode).toBe(202);
    const jobs = await pool.query<{ kind: string; status: string }>(
      `select kind, status from jobs where payload->>'video_id' = $1`,
      [video.id],
    );
    expect(jobs.rows).toEqual([{ kind: 'transcode', status: 'queued' }]);
    const status = await pool.query<{ status: string }>('select status from videos where id=$1', [
      video.id,
    ]);
    expect(status.rows[0]?.status).toBe('uploaded');

    expect((await call('POST', url, creator)).statusCode).toBe(409);
    expect(
      (await pool.query(`select 1 from jobs where payload->>'video_id' = $1`, [video.id])).rowCount,
    ).toBe(1);
  });

  it('a deleted video cannot be completed, even with its source object re-uploaded', async () => {
    const creator = await account();
    const { video } = await createVideo(creator);
    storage.objects.set(`uploads/${video.id}/source`, 1000);
    expect((await call('DELETE', `/api/videos/${video.id}`, creator)).statusCode).toBe(204);
    // delete removed the uploaded source object
    expect(storage.objects.has(`uploads/${video.id}/source`)).toBe(false);
    // a still-valid presigned PUT writes it again
    storage.objects.set(`uploads/${video.id}/source`, 1000);
    const res = await call('POST', `/api/videos/${video.id}/upload-complete`, creator);
    expect(res.statusCode).toBe(404);
    expect(
      (await pool.query(`select 1 from jobs where payload->>'video_id' = $1`, [video.id])).rowCount,
    ).toBe(0);
  });

  it('concurrent completes queue exactly one job', async () => {
    const creator = await account();
    const { video } = await createVideo(creator);
    storage.objects.set(`uploads/${video.id}/source`, 1000);
    const url = `/api/videos/${video.id}/upload-complete`;
    const codes = (await Promise.all([1, 2, 3, 4].map(() => call('POST', url, creator)))).map(
      (r) => r.statusCode,
    );
    expect(codes.filter((c) => c === 202)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(3);
    expect(
      (await pool.query(`select 1 from jobs where payload->>'video_id' = $1`, [video.id])).rowCount,
    ).toBe(1);
  });

  it('check order: 401, 403, 404 (other owner, bad uuid), admin allowed', async () => {
    const owner = await account();
    const { video } = await createVideo(owner);
    const url = `/api/videos/${video.id}/upload-complete`;
    expect((await call('POST', url)).statusCode).toBe(401);
    expect((await call('POST', url, await account('viewer'))).statusCode).toBe(403);
    expect((await call('POST', url, await account())).statusCode).toBe(404);
    expect((await call('POST', '/api/videos/not-a-uuid/upload-complete', owner)).statusCode).toBe(
      404,
    );
    expect(
      (await call('POST', `/api/videos/${randomUUID()}/upload-complete`, owner)).statusCode,
    ).toBe(404);
    // admin passes the owner check and reaches the missing-object 400
    expect((await call('POST', url, await account('admin'))).statusCode).toBe(400);
  });
});

describe('visibility', () => {
  it('private and draft videos are 404 for others, even though the id exists', async () => {
    const owner = await account();
    const other = await account();
    const { video } = await createVideo(owner, { visibility: 'private' });
    expect((await call('GET', `/api/videos/${video.id}`, owner)).statusCode).toBe(200);
    expect((await call('GET', `/api/videos/${video.id}`, await account('admin'))).statusCode).toBe(
      200,
    );
    expect((await call('GET', `/api/videos/${video.id}`, other)).statusCode).toBe(404);
    expect((await call('GET', `/api/videos/${video.id}`)).statusCode).toBe(404);

    await pool.query(`update videos set status = 'ready' where id = $1`, [video.id]);
    expect((await call('GET', `/api/videos/${video.id}`, other)).statusCode).toBe(404);
    await pool.query(`update videos set visibility = 'unlisted' where id = $1`, [video.id]);
    expect((await call('GET', `/api/videos/${video.id}`)).statusCode).toBe(200);
    await pool.query(`update videos set status = 'draft' where id = $1`, [video.id]);
    expect((await call('GET', `/api/videos/${video.id}`)).statusCode).toBe(404);
  });

  it('playback only when ready; resume_at omitted, never null', async () => {
    const owner = await account();
    const { video } = await createVideo(owner);
    const draft = (await call('GET', `/api/videos/${video.id}`, owner)).json();
    expect(draft).not.toHaveProperty('playback');
    expect(draft).not.toHaveProperty('resume_at');
    await pool.query(`update videos set status = 'ready', visibility = 'public' where id = $1`, [
      video.id,
    ]);
    const ready = (await call('GET', `/api/videos/${video.id}`)).json();
    expect(ready.playback).toEqual({
      hls: `http://storage.test/streamlab-media/videos/${video.id}/master.m3u8`,
      poster: `http://storage.test/streamlab-media/videos/${video.id}/poster.jpg`,
      thumbnails_vtt: `http://storage.test/streamlab-media/videos/${video.id}/thumbnails.vtt`,
    });
    expect(ready).not.toHaveProperty('resume_at');
  });
});

describe('progress', () => {
  it('PUT then GET returns resume_at; 401, 404 and 400 in order', async () => {
    const owner = await account();
    const viewer = await account('viewer');
    const { video } = await createVideo(owner);
    await pool.query(`update videos set status = 'ready', visibility = 'public' where id = $1`, [
      video.id,
    ]);
    const url = `/api/videos/${video.id}/progress`;
    expect((await call('PUT', url, undefined, { position_s: 1 })).statusCode).toBe(401);
    expect((await call('PUT', url, viewer, { position_s: -1 })).statusCode).toBe(400);
    expect((await call('PUT', url, viewer, { position_s: 'x' })).statusCode).toBe(400);
    expect((await call('PUT', url, viewer, { position_s: 12.5 })).statusCode).toBe(204);
    expect((await call('PUT', url, viewer, { position_s: 30 })).statusCode).toBe(204);
    expect((await call('GET', `/api/videos/${video.id}`, viewer)).json().resume_at).toBe(30);
    expect((await call('GET', `/api/videos/${video.id}`, owner)).json()).not.toHaveProperty(
      'resume_at',
    );

    await pool.query(`update videos set visibility = 'private' where id = $1`, [video.id]);
    expect((await call('PUT', url, viewer, { position_s: 1 })).statusCode).toBe(404);
    expect(
      (await call('PUT', '/api/videos/nope/progress', viewer, { position_s: 1 })).statusCode,
    ).toBe(404);
  });
});

describe('catalog', () => {
  it('hides drafts, private and unlisted videos', async () => {
    const owner = await account();
    const tag = `hide${randomUUID().slice(0, 8)}`;
    const mk = (visibility: string, status: string) =>
      pool.query(
        `insert into videos (owner_id, title, visibility, status, tags) values ($1, $2, $3, $4, $5)
         returning id`,
        [owner.id, `${visibility}-${status}`, visibility, status, [tag]],
      );
    await mk('public', 'draft');
    await mk('private', 'ready');
    await mk('unlisted', 'ready');
    await mk('public', 'processing');
    const shown = (await mk('public', 'ready')).rows[0].id as string;
    const res = (await call('GET', `/api/videos?tag=${tag}`)).json();
    expect(res.items.map((i: { id: string }) => i.id)).toEqual([shown]);
    expect(res.next_cursor).toBeNull();
    expect(res.items[0].poster).toContain(`/videos/${shown}/poster.jpg`);
  });

  it('pagination returns next_cursor and no duplicates across pages', async () => {
    const owner = await account();
    const tag = `page${randomUUID().slice(0, 8)}`;
    await seedReady(owner.id, 25, { tags: [tag] });
    // identical created_at values must still page cleanly
    await pool.query(
      `update videos set created_at = (select created_at from videos where tags = $1 order by created_at limit 1) where tags = $1 and title in ('seed 3','seed 4','seed 5')`,
      [[tag]],
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url: string = `/api/videos?tag=${tag}&limit=10${cursor ? `&cursor=${cursor}` : ''}`;
      const res = (await call('GET', url)).json() as {
        items: { id: string }[];
        next_cursor: string | null;
      };
      seen.push(...res.items.map((i) => i.id));
      cursor = res.next_cursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
    const { rows } = await pool.query<{ id: string }>(
      `select id from videos where tags = $1 order by created_at desc, id desc`,
      [[tag]],
    );
    expect(seen).toEqual(rows.map((r) => r.id));
  });

  it('exactly one page of results has a null cursor', async () => {
    const owner = await account();
    const tag = `one${randomUUID().slice(0, 8)}`;
    await seedReady(owner.id, 3, { tags: [tag] });
    const res = (await call('GET', `/api/videos?tag=${tag}&limit=3`)).json();
    expect(res.items).toHaveLength(3);
    expect(res.next_cursor).toBeNull();
  });

  it('search q matches title case-insensitively and treats wildcards literally', async () => {
    const owner = await account();
    const key = randomUUID().slice(0, 8);
    await seedReady(owner.id, 1, { title: `Hello World ${key}` });
    await seedReady(owner.id, 1, { title: `100% legit ${key}` });
    await seedReady(owner.id, 1, { title: `1000 legit ${key}` });
    const titles = async (q: string) =>
      (
        (await call('GET', `/api/videos?q=${encodeURIComponent(q)}`)).json().items as {
          title: string;
        }[]
      ).map((i) => i.title);
    expect(await titles(`hello WORLD ${key}`)).toEqual([`Hello World ${key}`]);
    expect(await titles(`100% legit ${key}`)).toEqual([`100% legit ${key}`]);
    expect(await titles(`_ello World ${key}`)).toEqual([]);
    expect(await titles(`%${key}`)).toEqual([]);
    expect(await titles('% legit')).toEqual([`100% legit ${key}`]);
  });

  it('tag filter is exact and case-insensitive on input', async () => {
    const owner = await account();
    const tag = `tg${randomUUID().slice(0, 8)}`;
    await seedReady(owner.id, 1, { tags: [tag] });
    await seedReady(owner.id, 1, { tags: [`${tag}x`] });
    const items = (await call('GET', `/api/videos?tag=${tag.toUpperCase()}`)).json().items;
    expect(items).toHaveLength(1);
  });

  it('bad cursor or limit is 400', async () => {
    const id = randomUUID();
    const impossible = (ts: string) => Buffer.from(`${ts}|${id}`).toString('base64url');
    const qs = [
      'cursor=garbage!',
      'cursor=bm9wZQ',
      `cursor=${impossible('2026-13-45 99:99:99+00')}`,
      `cursor=${impossible('2026-02-30 10:00:00+00')}`,
      `cursor=${impossible('0000-01-01 10:00:00+00')}`,
      'limit=0',
      'limit=51',
      'limit=abc',
      'q=a%00b',
      'tag=a%00b',
      `q=${'x'.repeat(201)}`,
    ];
    for (const q of qs) {
      const res = await call('GET', `/api/videos?${q}`);
      expect(res.statusCode, q).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
  });
});

describe('NUL bytes and lengths in bodies', () => {
  it('are 400 validation_error, not 500', async () => {
    const creator = await account();
    const bad = [
      { title: 'a\u0000b', size_bytes: 5 },
      { title: 'x', description: 'a\u0000b', size_bytes: 5 },
      { title: 'x', tags: ['a\u0000b'], size_bytes: 5 },
    ];
    for (const payload of bad) {
      const res = await call('POST', '/api/videos', creator, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
    const { video } = await createVideo(creator);
    const res = await call('PATCH', `/api/videos/${video.id}`, creator, { title: 'a\u0000b' });
    expect(res.statusCode).toBe(400);
  });
});

describe('PATCH /api/videos/:id', () => {
  it('updates fields, lowercases tags, and sets published_at on first public+ready', async () => {
    const owner = await account();
    const { video } = await createVideo(owner);
    const url = `/api/videos/${video.id}`;
    const res = await call('PATCH', url, owner, { title: 'new', tags: ['A', 'b'] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ title: 'new', tags: ['a', 'b'], published_at: null });
    // public while still a draft does not publish
    expect(
      (await call('PATCH', url, owner, { visibility: 'public' })).json().published_at,
    ).toBeNull();
    await pool.query(`update videos set status = 'ready' where id = $1`, [video.id]);
    const pub = (await call('PATCH', url, owner, { description: 'd' })).json();
    expect(pub.published_at).not.toBeNull();
    const first = pub.published_at;
    await call('PATCH', url, owner, { visibility: 'private' });
    expect((await call('PATCH', url, owner, { visibility: 'public' })).json().published_at).toBe(
      first,
    );
  });

  it('check order: 401, 403, 404 before 400', async () => {
    const owner = await account();
    const { video } = await createVideo(owner);
    const url = `/api/videos/${video.id}`;
    expect((await call('PATCH', url, undefined, { title: 'x' })).statusCode).toBe(401);
    expect((await call('PATCH', url, await account('viewer'), { title: 'x' })).statusCode).toBe(
      403,
    );
    expect((await call('PATCH', url, await account(), {})).statusCode).toBe(404);
    expect((await call('PATCH', url, owner, {})).statusCode).toBe(400);
    expect((await call('PATCH', url, owner, { title: '' })).statusCode).toBe(400);
    expect((await call('PATCH', url, owner, { status: 'ready' })).statusCode).toBe(400);
    expect(
      (await call('PATCH', url, await account('admin'), { title: 'by admin' })).statusCode,
    ).toBe(200);
  });
});

describe('DELETE /api/videos/:id', () => {
  it('removes the row and the objects; 404 for non-owners', async () => {
    const owner = await account();
    const { video } = await createVideo(owner);
    storage.objects.set(`uploads/${video.id}/source`, 1);
    storage.objects.set(`media/videos/${video.id}/master.m3u8`, 1);
    storage.objects.set(`media/videos/${video.id}/v720/seg0.ts`, 1);
    storage.objects.set(`media/videos/${randomUUID()}/master.m3u8`, 1);
    const before = storage.objects.size;
    const url = `/api/videos/${video.id}`;
    expect((await call('DELETE', url)).statusCode).toBe(401);
    expect((await call('DELETE', url, await account('viewer'))).statusCode).toBe(403);
    expect((await call('DELETE', url, await account())).statusCode).toBe(404);
    expect(storage.objects.size).toBe(before);

    expect((await call('DELETE', url, owner)).statusCode).toBe(204);
    expect(storage.objects.size).toBe(before - 3);
    expect((await pool.query('select 1 from videos where id = $1', [video.id])).rowCount).toBe(0);
    expect((await call('DELETE', url, owner)).statusCode).toBe(404);
  });

  it('keeps the row when storage deletion fails, so it can be retried', async () => {
    const owner = await account();
    const { video } = await createVideo(owner);
    const original = storage.deletePrefix;
    storage.deletePrefix = async () => {
      throw new Error('boom');
    };
    try {
      expect((await call('DELETE', `/api/videos/${video.id}`, owner)).statusCode).toBe(500);
    } finally {
      storage.deletePrefix = original;
    }
    expect((await pool.query('select 1 from videos where id = $1', [video.id])).rowCount).toBe(1);
    expect((await call('DELETE', `/api/videos/${video.id}`, owner)).statusCode).toBe(204);
  });
});

describe('GET /api/me/videos', () => {
  it('lists only the creator own videos in any status, newest first', async () => {
    const owner = await account();
    const other = await account();
    const a = await createVideo(owner);
    const b = await createVideo(owner);
    await createVideo(other);
    const res = await call('GET', '/api/me/videos', owner);
    expect(res.statusCode).toBe(200);
    expect(res.json().map((v: { id: string }) => v.id)).toEqual([b.video.id, a.video.id]);
    expect((await call('GET', '/api/me/videos')).statusCode).toBe(401);
    expect((await call('GET', '/api/me/videos', await account('viewer'))).statusCode).toBe(403);
  });
});
