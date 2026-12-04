import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPool, migrate } from '../src/db.js';
import { MAX_ATTEMPTS, fail, type Job } from '../src/jobs/queue.js';
import { mediaPrefix, sourceKey, type Storage } from '../src/storage.js';
import { MediaError, buildHlsArgs, ladder, probe, runFfmpeg } from '../src/worker/ffmpeg.js';
import { buildThumbnailsVtt, makeSprite } from '../src/worker/sprite.js';
import { handleTranscode, transcodeVideo } from '../src/worker/transcode.js';
import {
  MIGRATIONS_DIR,
  TEST_DATABASE_URL,
  createMemoryStorage,
  resetSchema,
  type MemoryStorage,
} from './helpers.js';

// everything the tests write stays inside the repo's scratch folder
const SCRATCH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../.local-ci/scratch/local-streaming/transcode-test',
);
process.env.TMPDIR = SCRATCH;

let pool: pg.Pool;
const clips = new Map<string, string>();

function makeClip(
  name: string,
  size: string,
  seconds: number,
  audio: boolean,
  pixFmt = 'yuv420p',
  vf?: string,
): string {
  const out = path.join(SCRATCH, `${name}.mp4`);
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i'];
  args.push(`testsrc2=size=${size}:rate=24:duration=${seconds}`);
  if (audio) args.push('-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`);
  if (vf) args.push('-vf', vf); // odd sizes need 4:4:4 and a crop; testsrc2 rounds to even
  args.push('-c:v', 'libx264', '-pix_fmt', pixFmt);
  if (audio) args.push('-c:a', 'aac', '-shortest');
  args.push(out);
  execFileSync('ffmpeg', args);
  clips.set(name, out);
  return out;
}

beforeAll(async () => {
  mkdirSync(SCRATCH, { recursive: true });
  makeClip('av', '640x360', 3, true);
  makeClip('video-only', '320x180', 2, false);
  makeClip('long', '160x90', 12, false);
  makeClip('odd', '320x182', 2, true, 'yuv444p', 'format=yuv444p,crop=320:181');
  const junk = path.join(SCRATCH, 'junk.txt');
  execFileSync('sh', ['-c', `echo "this is not a video" > "${junk}"`]);
  clips.set('junk', junk);
  pool = createPool(TEST_DATABASE_URL);
  await resetSchema(pool);
  await migrate(pool, MIGRATIONS_DIR);
});
afterAll(async () => {
  await pool.end();
  rmSync(SCRATCH, { recursive: true, force: true });
});
beforeEach(async () => {
  await pool.query('delete from videos');
});

describe('ladder', () => {
  it('1080 gives four rungs with the constraint bitrates', () => {
    expect(ladder(1080)).toEqual([
      { height: 1080, videoKbps: 5000 },
      { height: 720, videoKbps: 2800 },
      { height: 480, videoKbps: 1400 },
      { height: 360, videoKbps: 800 },
    ]);
  });
  it('720 gives 720/480/360', () => {
    expect(ladder(720).map((r) => r.height)).toEqual([720, 480, 360]);
  });
  it('is capped at the source and never upscales', () => {
    expect(ladder(1000).map((r) => r.height)).toEqual([720, 480, 360]);
    expect(ladder(4320).map((r) => r.height)).toEqual([1080, 720, 480, 360]);
  });
  it('below 360 is one rendition at the source height rounded down to even', () => {
    expect(ladder(181)).toEqual([{ height: 180, videoKbps: 800 }]);
    expect(ladder(359)).toEqual([{ height: 358, videoKbps: 800 }]);
  });
});

describe('buildHlsArgs', () => {
  it('has no audio entries in the stream map without audio', () => {
    const args = buildHlsArgs('in', 'out', ladder(720), false);
    expect(args[args.indexOf('-var_stream_map') + 1]).toBe('v:0 v:1 v:2');
    expect(args).not.toContain('aac');
  });
  it('pairs each video with an audio stream when there is audio', () => {
    const args = buildHlsArgs('in', 'out', ladder(480), true);
    expect(args[args.indexOf('-var_stream_map') + 1]).toBe('v:0,a:0 v:1,a:1');
    expect(args).toContain('aac');
  });
});

describe('probe', () => {
  it('reads a clip', async () => {
    const p = await probe(clips.get('av')!);
    expect(p).toMatchObject({ width: 640, height: 360, hasAudio: true, hasVideo: true });
    expect(p.durationS).toBeGreaterThan(2.5);
  });
  it('reports a clip without audio', async () => {
    expect((await probe(clips.get('video-only')!)).hasAudio).toBe(false);
  });
  it('text file input fails with MediaError', async () => {
    await expect(probe(clips.get('junk')!)).rejects.toBeInstanceOf(MediaError);
  });
  it('audio-only input fails with MediaError no video stream', async () => {
    const wav = path.join(SCRATCH, 'tone.wav');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=d=1', wav]);
    await expect(probe(wav)).rejects.toThrow('no video stream');
  });
});

describe('ffmpeg timeout', () => {
  it('scales the limit with the duration, with a 120 s floor', async () => {
    const { ffmpegTimeoutMs } = await import('../src/worker/ffmpeg.js');
    expect(ffmpegTimeoutMs()).toBe(120_000);
    expect(ffmpegTimeoutMs(5)).toBe(120_000);
    expect(ffmpegTimeoutMs(60)).toBe(600_000);
  });

  it('kills a hung ffmpeg with a plain (retryable) error', async () => {
    const started = Date.now();
    const err = await runFfmpeg(
      [
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=s=1280x720:r=60',
        '-t',
        '100000',
        '-f',
        'null',
        '-',
      ],
      undefined,
      undefined,
      400,
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(MediaError);
    expect((err as Error).message).toMatch(/timed out/);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('runFfmpeg', () => {
  it('reports progress as a fraction', async () => {
    const out = path.join(SCRATCH, 'progress');
    mkdirSync(path.join(out, 'v0'), { recursive: true });
    const seen: number[] = [];
    await runFfmpeg(
      buildHlsArgs(clips.get('video-only')!, out, ladder(180), false),
      (f) => seen.push(f),
      2,
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(Math.max(...seen)).toBeGreaterThan(0.5);
    expect(Math.max(...seen)).toBeLessThanOrEqual(1);
  });
  it('rejects with the stderr tail', async () => {
    await expect(runFfmpeg(['-loglevel', 'error', '-i', '/nonexistent/file'])).rejects.toThrow(
      /nonexistent/,
    );
  });
});

function listRel(dir: string, rel = ''): string[] {
  return readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listRel(dir, path.posix.join(rel, e.name)) : [path.posix.join(rel, e.name)],
  );
}

describe('makeSprite', () => {
  it('writes sprite, poster and one vtt cue per tile with xywh', async () => {
    const dir = path.join(SCRATCH, 'sprite');
    mkdirSync(dir, { recursive: true });
    await makeSprite(clips.get('av')!, dir, 3);
    expect(listRel(dir).sort()).toEqual(['poster.jpg', 'sprite.jpg', 'thumbnails.vtt']);
    const vtt = readFileSync(path.join(dir, 'thumbnails.vtt'), 'utf8');
    expect(vtt.startsWith('WEBVTT')).toBe(true);
    expect(vtt.match(/-->/g)).toHaveLength(1);
    expect(vtt).toContain('sprite.jpg#xywh=0,0,160,90');
  });
  it('one tile per interval of a longer clip, matching the sprite image', async () => {
    const dir = path.join(SCRATCH, 'sprite-long');
    mkdirSync(dir, { recursive: true });
    await makeSprite(clips.get('long')!, dir, 12);
    const vtt = readFileSync(path.join(dir, 'thumbnails.vtt'), 'utf8');
    expect(vtt.match(/xywh=/g)).toHaveLength(3);
    expect(vtt).toContain('00:00:10.000 --> 00:00:12.000');
    const size = execFileSync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'stream=width,height',
      '-of',
      'csv=p=0',
      path.join(dir, 'sprite.jpg'),
    ])
      .toString()
      .trim();
    expect(size).toBe('1600,90');
  });
  it('lays tiles ten to a row, one cue each', () => {
    const vtt = buildThumbnailsVtt(12, 5, 58);
    expect(vtt.match(/sprite\.jpg#xywh=/g)).toHaveLength(12);
    expect(vtt).toContain('sprite.jpg#xywh=0,90,160,90');
    expect(vtt).toContain('sprite.jpg#xywh=160,90,160,90');
    expect(vtt).toContain('00:00:55.000 --> 00:00:58.000');
  });
});

// ---- pipeline ---------------------------------------------------------------------------

interface Harness {
  storage: MemoryStorage;
  uploaded: Map<string, string>;
  deps: { pool: pg.Pool; storage: Storage; tmpRoot: string };
}

/** Memory storage whose getToFile serves `clip` and whose putFile records the key and type. */
function harness(clip: string, onGet?: () => Promise<void>): Harness {
  const storage = createMemoryStorage();
  const uploaded = new Map<string, string>();
  storage.getToFile = async (_b, _k, dest) => {
    copyFileSync(clip, dest);
    await onGet?.();
  };
  storage.putFile = async (bucket, key, _p, type) => {
    storage.objects.set(`${bucket}/${key}`, 1);
    uploaded.set(key, type);
  };
  return { storage, uploaded, deps: { pool, storage, tmpRoot: SCRATCH } };
}

async function newVideo(visibility = 'private'): Promise<string> {
  const id = randomUUID();
  const email = `${randomUUID()}@example.com`;
  const { rows } = await pool.query<{ id: string }>(
    `insert into users (email, password_hash, role) values ($1, 'x', 'creator')
     on conflict do nothing returning id`,
    [email],
  );
  await pool.query(
    `insert into videos (id, owner_id, title, visibility, status, source_key)
     values ($1, $2, 't', $3, 'uploaded', $4)`,
    [id, rows[0]!.id, visibility, sourceKey(id)],
  );
  return id;
}

interface Row {
  status: string;
  progress: number;
  error: string | null;
  duration_s: number | null;
  height: number | null;
  published_at: Date | null;
}
async function row(id: string): Promise<Row> {
  const { rows } = await pool.query<Row>(
    'select status, progress, error, duration_s::float8 as duration_s, height, published_at from videos where id = $1',
    [id],
  );
  return rows[0]!;
}

function job(videoId: string, attempts = 1): Job {
  return {
    id: randomUUID(),
    kind: 'transcode',
    payload: { video_id: videoId },
    status: 'running',
    attempts,
    runAfter: new Date(),
    leasedUntil: null,
    lastError: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function keysOf(h: Harness, id: string): string[] {
  const prefix = `media/${mediaPrefix(id)}`;
  return [...h.storage.objects.keys()]
    .filter((k) => k.startsWith(prefix))
    .map((k) => k.slice(prefix.length));
}

describe('transcodeVideo', () => {
  it('640x360 3s clip produces master.m3u8 with 1 variant and segments', async () => {
    const id = await newVideo('public');
    const h = harness(clips.get('av')!);
    await handleTranscode(job(id), h.deps);
    const v = await row(id);
    expect(v).toMatchObject({ status: 'ready', progress: 100, error: null, height: 360 });
    expect(v.duration_s).toBeGreaterThan(2.5);
    expect(v.published_at).not.toBeNull();
    const keys = keysOf(h, id);
    expect(keys).toEqual(
      expect.arrayContaining([
        'master.m3u8',
        'v0/index.m3u8',
        'sprite.jpg',
        'thumbnails.vtt',
        'poster.jpg',
      ]),
    );
    expect(keys.some((k) => /^v0\/seg_\d{5}\.m4s$/.test(k))).toBe(true);
    expect(keys.some((k) => k.startsWith('v1/'))).toBe(false);
    expect(h.uploaded.get(`${mediaPrefix(id)}master.m3u8`)).toBe('application/vnd.apple.mpegurl');
    expect(h.uploaded.get(`${mediaPrefix(id)}poster.jpg`)).toBe('image/jpeg');
    expect(readdirSync(SCRATCH).filter((n) => n.startsWith('transcode-'))).toEqual([]);
  });

  it('a private video does not get published_at', async () => {
    const id = await newVideo('private');
    await transcodeVideo(id, harness(clips.get('av')!).deps);
    expect((await row(id)).published_at).toBeNull();
  });

  it('video-only clip transcodes and master has no audio group', async () => {
    const id = await newVideo();
    const captured: Record<string, string> = {};
    const h = harness(clips.get('video-only')!);
    h.storage.putFile = async (bucket, key, p) => {
      h.storage.objects.set(`${bucket}/${key}`, 1);
      if (key.endsWith('master.m3u8')) captured.master = readFileSync(p, 'utf8');
    };
    await transcodeVideo(id, h.deps);
    expect((await row(id)).status).toBe('ready');
    expect(captured.master).toContain('#EXT-X-STREAM-INF');
    expect(captured.master).not.toContain('TYPE=AUDIO');
    expect(captured.master).not.toContain('mp4a');
  });

  it('320x181 clip transcodes', async () => {
    const id = await newVideo();
    const h = harness(clips.get('odd')!);
    await transcodeVideo(id, h.deps);
    expect(await row(id)).toMatchObject({ status: 'ready', height: 181 });
    expect(keysOf(h, id)).toContain('v0/index.m3u8');
    expect(keysOf(h, id).some((k) => k.startsWith('v1/'))).toBe(false);
  });

  it('text file input fails with MediaError and the job completes without retry', async () => {
    const id = await newVideo();
    const h = harness(clips.get('junk')!);
    await expect(handleTranscode(job(id), h.deps)).resolves.toBeUndefined();
    const v = await row(id);
    expect(v.status).toBe('failed');
    expect(v.error).toMatch(/unreadable media|no video stream/);
    expect(keysOf(h, id)).toEqual([]);
  });

  it('a non-media error rethrows; only the final attempt marks the video failed', async () => {
    const id = await newVideo();
    const h = harness(clips.get('av')!);
    h.storage.getToFile = async () => {
      throw new Error('storage down\0');
    };
    await expect(handleTranscode(job(id, 1), h.deps)).rejects.toThrow('storage down');
    expect((await row(id)).status).toBe('processing');
    await expect(handleTranscode(job(id, MAX_ATTEMPTS), h.deps)).rejects.toThrow('storage down');
    expect(await row(id)).toMatchObject({ status: 'failed', error: 'storage down' });
  });

  it('a video deleted mid-transcode gets no outputs', async () => {
    const id = await newVideo('public');
    const h = harness(clips.get('av')!, async () => {
      await pool.query('delete from videos where id = $1', [id]);
    });
    await expect(transcodeVideo(id, h.deps)).resolves.toBeUndefined();
    expect(keysOf(h, id)).toEqual([]);
    expect(h.uploaded.size).toBe(0);
  });

  it('a video deleted during the upload has its outputs removed again', async () => {
    const id = await newVideo();
    const h = harness(clips.get('av')!);
    const put = h.storage.putFile;
    h.storage.putFile = async (...a) => {
      await put(...a);
      await pool.query('delete from videos where id = $1', [id]);
    };
    await transcodeVideo(id, h.deps);
    expect(keysOf(h, id)).toEqual([]);
  });

  it('a missing video is a no-op', async () => {
    const h = harness(clips.get('av')!);
    await transcodeVideo(randomUUID(), h.deps);
    expect(h.uploaded.size).toBe(0);
  });

  it('refuses the source of a deleted video and removes the orphaned object', async () => {
    const id = randomUUID();
    const h = harness(clips.get('av')!);
    h.storage.objects.set(`uploads/${sourceKey(id)}`, 1000);
    await transcodeVideo(id, h.deps);
    expect(h.storage.objects.has(`uploads/${sourceKey(id)}`)).toBe(false);
    expect(h.uploaded.size).toBe(0);
  });

  it('rerunning replaces earlier outputs', async () => {
    const id = await newVideo();
    const h = harness(clips.get('av')!);
    h.storage.objects.set(`media/${mediaPrefix(id)}stale.ts`, 1);
    await transcodeVideo(id, h.deps);
    expect(keysOf(h, id)).not.toContain('stale.ts');
  });
});

describe('queue fail', () => {
  it('stores a message containing NUL bytes', async () => {
    await pool.query('delete from jobs');
    const { rows } = await pool.query<{ id: string }>(
      `insert into jobs (kind, payload, status, attempts, leased_until)
       values ('transcode', '{}', 'running', 1, now() + interval '1 minute') returning id`,
    );
    const ok = await fail(pool, { id: rows[0]!.id, attempts: 1 }, new Error('bad\0 bytes'));
    expect(ok).toBe(true);
    const r = await pool.query<{ last_error: string }>(
      'select last_error from jobs where id = $1',
      [rows[0]!.id],
    );
    expect(r.rows[0]!.last_error).toBe('bad bytes');
  });
});
