import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DB_URL, api, newClient, signup, sql, type Client } from './helpers.js';

interface Video {
  id: string;
  owner_id: string;
  status: string;
  visibility: string;
  tags: string[];
  resume_at?: number;
  playback?: unknown;
}
interface Created {
  video: Video;
  upload: { url: string; method: string; headers: Record<string, string> };
}
interface Page {
  items: { id: string; title: string }[];
  next_cursor: string | null;
}
interface ErrorBody {
  error: { code: string };
}

const MAX_BYTES = 2 * 1024 ** 3;

// tests that mark videos ready by SQL: skipped without a database, loud in CI
const needsDb = it.skipIf(!DB_URL && !process.env.CI);
function requireDb(): void {
  if (!DB_URL) throw new Error('STREAMLAB_DB_URL must be set when CI is set');
}

async function creator(): Promise<Client> {
  const c = newClient();
  await signup(c, 'creator');
  return c;
}

async function createVideo(c: Client, extra: Record<string, unknown> = {}, size = 2048) {
  const res = await c.json<Created>('POST', '/api/videos', {
    title: `contract ${randomUUID()}`,
    size_bytes: size,
    ...extra,
  });
  expect(res.status).toBe(201);
  return res.body;
}

async function putSource(created: Created, size = 2048): Promise<Response> {
  return fetch(created.upload.url, {
    method: created.upload.method,
    headers: created.upload.headers,
    body: new Uint8Array(size),
  });
}

describe('videos', () => {
  it('creator creates a video and gets a presigned PUT that accepts the file', async () => {
    const c = await creator();
    const created = await createVideo(c);
    expect(created.video.status).toBe('draft');
    expect(created.upload.method).toBe('PUT');
    expect(created.upload.url).toContain(created.video.id);
    expect((await putSource(created)).status).toBe(200);

    const done = await c.json('POST', `/api/videos/${created.video.id}/upload-complete`);
    expect(done.status).toBe(202);
    const got = await c.json<Video>('GET', `/api/videos/${created.video.id}`);
    expect(got.body.status).toBe('uploaded');
  });

  it('a presigned PUT refuses a body of a different size', async () => {
    const created = await createVideo(await creator(), {}, 2048);
    expect((await putSource(created, 4096)).ok).toBe(false);
  });

  it('size over 2 GB is 400', async () => {
    const c = await creator();
    const res = await c.json<ErrorBody>('POST', '/api/videos', {
      title: 'too big',
      size_bytes: MAX_BYTES + 1,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    const ok = await c.json('POST', '/api/videos', { title: 'max', size_bytes: MAX_BYTES });
    expect(ok.status).toBe(201);
  });

  it('upload-complete without an upload is 400', async () => {
    const c = await creator();
    const { video } = await createVideo(c);
    const res = await c.json<ErrorBody>('POST', `/api/videos/${video.id}/upload-complete`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('upload-complete twice is 409', async () => {
    const c = await creator();
    const created = await createVideo(c);
    expect((await putSource(created)).status).toBe(200);
    const url = `/api/videos/${created.video.id}/upload-complete`;
    expect((await c.json('POST', url)).status).toBe(202);
    const again = await c.json<ErrorBody>('POST', url);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('conflict');
  });

  it('owner-only checks run 401, 403, 404 in order', async () => {
    const owner = await creator();
    const { video } = await createVideo(owner);
    const url = `/api/videos/${video.id}`;
    expect((await api('/api/videos/' + video.id, { method: 'DELETE' })).status).toBe(401);
    const viewer = newClient();
    await signup(viewer);
    expect((await viewer.json('PATCH', url, { title: 'x' })).status).toBe(403);
    expect((await (await creator()).json('PATCH', url, { title: 'x' })).status).toBe(404);
    expect((await owner.json('PATCH', '/api/videos/not-a-uuid', { title: 'x' })).status).toBe(404);
    expect((await owner.json('PATCH', url, {})).status).toBe(400);
  });

  it('catalog hides drafts, private and unlisted videos', async () => {
    const c = await creator();
    const tag = `t${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    await createVideo(c, { tags: [tag], visibility: 'public' }); // draft
    await createVideo(c, { tags: [tag], visibility: 'private' });
    await createVideo(c, { tags: [tag], visibility: 'unlisted' });
    const res = await newClient().json<Page>('GET', `/api/videos?tag=${tag}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [], next_cursor: null });
  });

  it('private video is 404 for another user and signed out; the owner sees it', async () => {
    const owner = await creator();
    const { video } = await createVideo(owner, { visibility: 'private' });
    const url = `/api/videos/${video.id}`;
    expect((await owner.json('GET', url)).status).toBe(200);
    const other = newClient();
    await signup(other);
    const res = await other.json<ErrorBody>('GET', url);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    expect((await newClient().json('GET', url)).status).toBe(404);
    expect((await newClient().json('GET', '/api/videos/not-a-uuid')).status).toBe(404);
  });

  it('PATCH lowercases tags and updates metadata', async () => {
    const c = await creator();
    const { video } = await createVideo(c);
    const res = await c.json<Video & { title: string }>('PATCH', `/api/videos/${video.id}`, {
      title: 'renamed',
      tags: ['Mixed', 'CASE'],
      visibility: 'unlisted',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ title: 'renamed', tags: ['mixed', 'case'] });
    expect(res.body.visibility).toBe('unlisted');
  });

  it('progress PUT then GET returns resume_at', async () => {
    const owner = await creator();
    const { video } = await createVideo(owner);
    const url = `/api/videos/${video.id}`;
    expect((await newClient().json('PUT', `${url}/progress`, { position_s: 1 })).status).toBe(401);
    expect((await owner.json('PUT', `${url}/progress`, { position_s: -1 })).status).toBe(400);
    expect((await owner.json('PUT', `${url}/progress`, { position_s: 42.5 })).status).toBe(204);
    const got = await owner.json<Video>('GET', url);
    expect(got.body.resume_at).toBe(42.5);

    const stranger = newClient();
    await signup(stranger);
    expect((await stranger.json('PUT', `${url}/progress`, { position_s: 1 })).status).toBe(404);
  });

  needsDb('unlisted ready video is viewable by id when signed out', async () => {
    requireDb();
    const owner = await creator();
    const tag = `t${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const { video } = await createVideo(owner, { visibility: 'unlisted', tags: [tag] });
    const url = `/api/videos/${video.id}`;
    expect((await newClient().json('GET', url)).status).toBe(404); // still a draft
    await sql(`update videos set status = 'ready' where id = $1`, [video.id]);
    const res = await newClient().json<Video>('GET', url);
    expect(res.status).toBe(200);
    expect(res.body.playback).toMatchObject({ hls: expect.stringContaining(video.id) });
    // viewable by id, but not listed
    const list = await newClient().json<Page>('GET', `/api/videos?tag=${tag}`);
    expect(list.body.items).toEqual([]);
  });

  needsDb('first ready+public publish sets published_at', async () => {
    requireDb();
    const owner = await creator();
    const { video } = await createVideo(owner);
    const url = `/api/videos/${video.id}`;
    await sql(`update videos set status = 'ready' where id = $1`, [video.id]);
    const res = await owner.json<{ published_at: string | null }>('PATCH', url, {
      visibility: 'public',
    });
    expect(res.body.published_at).not.toBeNull();
  });

  needsDb('catalog pagination returns next_cursor and no duplicates across pages', async () => {
    requireDb();
    const owner = await creator();
    const tag = `t${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) ids.push((await createVideo(owner, { tags: [tag] })).video.id);
    await sql(
      `update videos set status = 'ready', visibility = 'public', published_at = now()
        where id = any($1::uuid[])`,
      [ids],
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs: string = `tag=${tag}&limit=10${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await newClient().json<Page>('GET', `/api/videos?${qs}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.items.map((i) => i.id));
      cursor = res.body.next_cursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(25);
    expect(new Set(seen)).toEqual(new Set(ids));
  });

  it('catalog rejects a bad cursor and bad limits with 400', async () => {
    const bad = await newClient().json<ErrorBody>('GET', '/api/videos?cursor=garbage!');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('validation_error');
    const impossible = Buffer.from(`2026-13-45 99:99:99+00|${randomUUID()}`).toString('base64url');
    expect((await newClient().json('GET', `/api/videos?cursor=${impossible}`)).status).toBe(400);
    expect((await newClient().json('GET', '/api/videos?q=a%00b')).status).toBe(400);
    expect((await newClient().json('GET', `/api/videos?q=${'x'.repeat(201)}`)).status).toBe(400);
    expect((await newClient().json('GET', '/api/videos?limit=51')).status).toBe(400);
    expect((await newClient().json('GET', '/api/videos?limit=0')).status).toBe(400);
  });

  needsDb('search q matches title case-insensitively', async () => {
    requireDb();
    const owner = await creator();
    const key = randomUUID().replaceAll('-', '').slice(0, 12);
    const { video } = await createVideo(owner, { title: `Mixed Case ${key}` });
    await sql(`update videos set status = 'ready', visibility = 'public' where id = $1`, [
      video.id,
    ]);
    for (const q of [`mixed case ${key}`, `MIXED CASE ${key}`.toUpperCase(), key]) {
      const res = await newClient().json<Page>('GET', `/api/videos?q=${encodeURIComponent(q)}`);
      expect(res.body.items.map((i) => i.id)).toEqual([video.id]);
    }
    const none = await newClient().json<Page>('GET', `/api/videos?q=${encodeURIComponent('%')}`);
    expect(none.body.items.every((i) => i.title.includes('%'))).toBe(true);
    // a literal % matches only titles that contain one
    const pct = await createVideo(owner, { title: `100% ${key}` });
    await sql(`update videos set status = 'ready', visibility = 'public' where id = $1`, [
      pct.video.id,
    ]);
    const hit = await newClient().json<Page>('GET', `/api/videos?q=${encodeURIComponent('100% ')}`);
    expect(hit.body.items.map((i) => i.id)).toContain(pct.video.id);
    expect(hit.body.items.every((i) => i.title.includes('100% '))).toBe(true);
  });

  it('delete removes the row and the objects', async () => {
    const c = await creator();
    const created = await createVideo(c);
    expect((await putSource(created)).status).toBe(200);
    const url = `/api/videos/${created.video.id}`;
    expect((await c.json('DELETE', url)).status).toBe(204);
    expect((await c.json('GET', url)).status).toBe(404);
    expect((await c.json('DELETE', url)).status).toBe(404);
    // the source object is gone, so a new upload-complete cannot succeed either
    expect((await c.json('POST', `${url}/upload-complete`)).status).toBe(404);
    const mine = await c.json<Video[]>('GET', '/api/me/videos');
    expect(mine.body.map((v) => v.id)).not.toContain(created.video.id);
  });
});
