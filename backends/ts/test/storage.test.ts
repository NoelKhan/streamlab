import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import {
  createStorage,
  mediaPrefix,
  sourceKey,
  UPLOAD_URL_TTL_S,
  type Storage,
} from '../src/storage.js';

// talks to the SeaweedFS from `make services-up`; skipped when it is not running
const config = loadConfig({ DATABASE_URL: 'postgresql://unused' });
const storage: Storage = createStorage(config);
let up = false;

beforeAll(async () => {
  up = await storage.ping().catch(() => false);
  if (!up && process.env.CI) throw new Error('object storage must be running when CI is set');
});

const live = (name: string, fn: () => Promise<void>) =>
  it(name, async (ctx) => {
    if (!up) ctx.skip();
    await fn();
  });

describe('object storage (live)', () => {
  live('presigned PUT accepts exactly the signed size and head sees it', async () => {
    const id = randomUUID();
    const key = sourceKey(id);
    expect(await storage.head('uploads', key)).toBeNull();
    const put = await storage.presignPut('uploads', key, 100);
    expect(put.url).toContain(`${config.s3.publicUrl}/${config.s3.uploadsBucket}/${key}`);
    expect(new URL(put.url).searchParams.get('X-Amz-Expires')).toBe(String(UPLOAD_URL_TTL_S));
    const wrong = await fetch(put.url, { method: 'PUT', body: new Uint8Array(200) });
    expect(wrong.ok).toBe(false);
    expect(await storage.head('uploads', key)).toBeNull();
    const ok = await fetch(put.url, { method: 'PUT', body: new Uint8Array(100) });
    expect(ok.status).toBe(200);
    expect(await storage.head('uploads', key)).toEqual({ size: 100 });
    await storage.deletePrefix('uploads', `${id}/`);
    expect(await storage.head('uploads', key)).toBeNull();
  });

  live('putFile/getToFile round-trip and media is anonymously readable', async () => {
    const id = randomUUID();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'storage-test-'));
    const src = path.join(dir, 'in.txt');
    await writeFile(src, '#EXTM3U\n');
    const key = `${mediaPrefix(id)}master.m3u8`;
    await storage.putFile('media', key, src, 'application/vnd.apple.mpegurl');
    const res = await fetch(storage.publicUrl(key));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('#EXTM3U\n');
    const out = path.join(dir, 'out.txt');
    await storage.getToFile('media', key, out);
    expect(await readFile(out, 'utf8')).toBe('#EXTM3U\n');
    await storage.deletePrefix('media', mediaPrefix(id));
    expect((await fetch(storage.publicUrl(key))).status).toBe(404);
  });

  live('deletePrefix removes nested objects only under the prefix', async () => {
    const id = randomUUID();
    const other = randomUUID();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'storage-test-'));
    const src = path.join(dir, 'f');
    await writeFile(src, 'x');
    for (const k of ['a', 'v720/b', 'v720/c/d']) {
      await storage.putFile('media', `${mediaPrefix(id)}${k}`, src, 'text/plain');
    }
    await storage.putFile('media', `${mediaPrefix(other)}keep`, src, 'text/plain');
    await storage.deletePrefix('media', mediaPrefix(id));
    expect(await storage.head('media', `${mediaPrefix(id)}v720/c/d`)).toBeNull();
    expect(await storage.head('media', `${mediaPrefix(other)}keep`)).toEqual({ size: 1 });
    await storage.deletePrefix('media', mediaPrefix(other));
  });
});
