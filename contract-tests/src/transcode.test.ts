import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { newClient, signup, type Client } from './helpers.js';

interface Video {
  id: string;
  status: string;
  progress: number;
  error: string | null;
  playback?: { hls: string; poster: string; thumbnails_vtt: string };
}
interface Created {
  video: Video;
  upload: { url: string; method: string; headers: Record<string, string> };
}

/** A 3 s 640x360 clip, fragmented mp4 so ffmpeg can write it to a pipe. Needs ffmpeg on PATH. */
function makeClip(): Buffer {
  return execFileSync(
    'ffmpeg',
    [
      ...['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i'],
      'testsrc2=size=640x360:rate=24:duration=3',
      ...['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3'],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest'],
      ...['-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'],
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
}

async function upload(c: Client, body: Buffer): Promise<string> {
  const res = await c.json<Created>('POST', '/api/videos', {
    title: `transcode ${randomUUID()}`,
    visibility: 'public',
    size_bytes: body.length,
  });
  expect(res.status).toBe(201);
  const { video, upload: target } = res.body;
  const put = await fetch(target.url, {
    method: target.method,
    headers: target.headers,
    body: new Uint8Array(body),
  });
  expect(put.status).toBe(200);
  expect((await c.json('POST', `/api/videos/${video.id}/upload-complete`)).status).toBe(202);
  return video.id;
}

/** Polls until the video leaves the queue (ready or failed); needs the worker running. */
async function settle(c: Client, id: string, timeoutMs = 110_000): Promise<Video> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await c.json<Video>('GET', `/api/videos/${id}`);
    expect(res.status).toBe(200);
    if (res.body.status === 'ready' || res.body.status === 'failed') return res.body;
    if (Date.now() > deadline) throw new Error(`video stuck in ${res.body.status}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function creator(): Promise<Client> {
  const c = newClient();
  await signup(c, 'creator');
  return c;
}

it('uploaded 3 s clip becomes ready with playback.hls reachable (GET master.m3u8 200)', async () => {
  const c = await creator();
  const id = await upload(c, makeClip());
  const video = await settle(c, id);
  expect(video.status).toBe('ready');
  expect(video.progress).toBe(100);
  expect(video.playback).toBeDefined();
  const master = await fetch(video.playback!.hls);
  expect(master.status).toBe(200);
  expect(await master.text()).toContain('#EXT-X-STREAM-INF');
  expect((await fetch(video.playback!.poster)).status).toBe(200);
  expect((await fetch(video.playback!.thumbnails_vtt)).status).toBe(200);
}, 120_000);

it('uploaded garbage bytes end as failed with an error message', async () => {
  const c = await creator();
  const id = await upload(c, randomBytes(4096));
  const video = await settle(c, id);
  expect(video.status).toBe('failed');
  expect(video.error).toEqual(expect.stringMatching(/\S/));
}, 120_000);
