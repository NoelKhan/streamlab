import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import { newClient, signup, type Client } from './helpers.js';

// Needs MediaMTX (make services-up), ffmpeg, the API and the worker. Output stays in scratch.
const SCRATCH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../.local-ci/scratch/local-streaming/live-contract',
);
mkdirSync(SCRATCH, { recursive: true });

interface Channel {
  id: string;
  live: boolean;
  viewers: number;
  playback?: { hls: string };
}
interface Created {
  channel: Channel;
  stream_key: string;
  ingest: { server: string; key: string };
}
interface Video {
  id: string;
  status: string;
  origin: string;
}

const running = new Set<ChildProcess>();
afterAll(() => {
  for (const p of running) p.kill('SIGKILL');
});

interface Publisher {
  proc: ChildProcess;
  /** Resolves with the exit code (null when killed by a signal). */
  exited: Promise<number | null>;
  stderr: () => string;
}

/** Publishes a synthetic stream; killed with SIGKILL after `maxMs` so a hang cannot leak. */
function publish(url: string, maxMs: number): Publisher {
  const proc = spawn(
    'ffmpeg',
    [
      ...['-hide_banner', '-loglevel', 'error', '-re'],
      ...['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=15'],
      ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100'],
      ...['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '15'],
      ...['-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'flv', url],
    ],
    { cwd: SCRATCH, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  running.add(proc);
  let err = '';
  proc.stderr?.on('data', (d: Buffer) => (err += d.toString()));
  const timer = setTimeout(() => proc.kill('SIGKILL'), maxMs);
  const exited = new Promise<number | null>((resolve) => {
    proc.on('exit', (code) => {
      clearTimeout(timer);
      running.delete(proc);
      resolve(code);
    });
  });
  return { proc, exited, stderr: () => err };
}

async function until<T>(
  what: string,
  timeoutMs: number,
  probe: () => Promise<T | undefined | false>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const got = await probe();
    if (got) return got;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function newChannel(c: Client, recordingVisibility = 'public'): Promise<Created> {
  const res = await c.json<Created>('POST', '/api/channels', {
    name: 'contract channel',
    recording_visibility: recordingVisibility,
  });
  expect(res.status).toBe(201);
  return res.body;
}

const publishUrl = (ch: Created): string => `${ch.ingest.server}/${ch.ingest.key}`;

it('GET /api/live is public, returns an array and exposes no key or owner fields', async () => {
  const res = await newClient().json<Record<string, unknown>[]>('GET', '/api/live');
  expect(res.status).toBe(200);
  expect(Array.isArray(res.body)).toBe(true);
  expect(res.body.length).toBeLessThanOrEqual(50);
  for (const item of res.body) {
    expect(Object.keys(item).sort()).toEqual(['id', 'live_since', 'name', 'viewers']);
  }
});

it('ffmpeg publishing testsrc2 to the ingest URL makes the channel live and index.m3u8 returns 200 within 20 s', async () => {
  const c = newClient();
  await signup(c, 'creator');
  const ch = await newChannel(c);
  const pub = publish(publishUrl(ch), 40_000);
  try {
    const live = await until('channel live', 20_000, async () => {
      const res = await c.json<Channel>('GET', `/api/channels/${ch.channel.id}`);
      return res.body.live ? res.body : undefined;
    });
    expect(live.playback?.hls).toMatch(/\/live\/.+\/index\.m3u8$/);
    await until('index.m3u8', 20_000, async () => (await fetch(live.playback!.hls)).status === 200);
    const listed = await c.json<{ id: string }[]>('GET', '/api/live');
    expect(listed.body.map((x) => x.id)).toContain(ch.channel.id);
  } finally {
    pub.proc.kill('SIGINT');
    await pub.exited;
  }
}, 60_000);

it('publishing with a wrong key is refused (ffmpeg exits non-zero)', async () => {
  const c = newClient();
  await signup(c, 'creator');
  const ch = await newChannel(c);
  const pub = publish(`${ch.ingest.server}/${ch.channel.id}?key=not-the-key`, 15_000);
  const code = await pub.exited;
  expect(code).not.toBeNull(); // refused by the server, not killed by the timeout
  expect(code).not.toBe(0);
  const res = await c.json<Channel>('GET', `/api/channels/${ch.channel.id}`);
  expect(res.body.live).toBe(false);
}, 30_000);

it('after stopping ffmpeg the channel goes offline and a ready live-origin video appears within 120 s', async () => {
  const c = newClient();
  await signup(c, 'creator');
  const ch = await newChannel(c);
  const pub = publish(publishUrl(ch), 60_000);
  await until('channel live', 20_000, async () => {
    const res = await c.json<Channel>('GET', `/api/channels/${ch.channel.id}`);
    return res.body.live;
  });
  // let a couple of 10 s recording segments be written
  await new Promise((r) => setTimeout(r, 12_000));
  pub.proc.kill('SIGINT');
  await pub.exited;
  await until('channel offline', 30_000, async () => {
    const res = await c.json<Channel>('GET', `/api/channels/${ch.channel.id}`);
    return !res.body.live;
  });
  const video = await until('ready live video', 120_000, async () => {
    const res = await c.json<Video[]>('GET', '/api/me/videos');
    return res.body.find((v) => v.origin === 'live' && v.status === 'ready');
  });
  expect(video.origin).toBe('live');
  const detail = await c.json<{ playback: { hls: string }; visibility: string }>(
    'GET',
    `/api/videos/${video.id}`,
  );
  expect(detail.body.visibility).toBe('public');
  expect((await fetch(detail.body.playback.hls)).status).toBe(200);
}, 180_000);
