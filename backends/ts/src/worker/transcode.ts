import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import { MAX_ATTEMPTS, MAX_ERROR_LENGTH, type Job } from '../jobs/queue.js';
import { mediaPrefix, sourceKey, type Storage } from '../storage.js';
import { MediaError, buildHlsArgs, cleanText, ladder, probe, runFfmpeg } from './ffmpeg.js';
import { makeSprite } from './sprite.js';

export interface TranscodeDeps {
  pool: pg.Pool;
  storage: Storage;
  tmpRoot: string;
}

export function defaultTmpRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.WORKER_TMP_DIR || tmpdir();
}

const PROGRESS_INTERVAL_MS = 1000;
const UPLOAD_CONCURRENCY = 4;

const CONTENT_TYPES: Record<string, string> = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.m4s': 'video/mp4',
  '.mp4': 'video/mp4',
  '.jpg': 'image/jpeg',
  '.vtt': 'text/vtt',
};

function storedError(message: string): string {
  return cleanText(message).slice(0, MAX_ERROR_LENGTH);
}

async function videoExists(pool: pg.Pool, id: string): Promise<boolean> {
  const res = await pool.query('select 1 from videos where id = $1', [id]);
  return res.rowCount === 1;
}

async function markFailed(pool: pg.Pool, id: string, message: string): Promise<void> {
  await pool.query(
    `update videos set status = 'failed', error = $2, updated_at = now() where id = $1`,
    [id, storedError(message)],
  );
}

async function listFiles(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(path.join(dir, rel), { withFileTypes: true })) {
    const r = path.posix.join(rel, e.name);
    if (e.isDirectory()) out.push(...(await listFiles(dir, r)));
    else out.push(r);
  }
  return out;
}

async function uploadDir(storage: Storage, dir: string, prefix: string): Promise<void> {
  const files = await listFiles(dir);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      const rel = files[next++]!;
      const type = CONTENT_TYPES[path.extname(rel)] ?? 'application/octet-stream';
      await storage.putFile('media', `${prefix}${rel}`, path.join(dir, rel), type);
    }
  };
  await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, files.length) }, worker));
}

/**
 * Runs the whole pipeline for one video: download the source, probe, encode the ladder, make
 * the sprite and poster, upload to `videos/<id>/`, mark ready. Unreadable input marks the video
 * failed and returns; any other error propagates so the caller can retry.
 */
export async function transcodeVideo(videoId: string, deps: TranscodeDeps): Promise<void> {
  const { pool, storage } = deps;
  const started = await pool.query(
    `update videos set status = 'processing', progress = 0, error = null, updated_at = now()
      where id = $1`,
    [videoId],
  );
  if (started.rowCount !== 1) {
    // the video was deleted: drop a source that was uploaded through a still-valid presigned PUT
    await storage.deletePrefix('uploads', `${videoId}/`);
    return;
  }

  await mkdir(deps.tmpRoot, { recursive: true });
  const work = await mkdtemp(path.join(deps.tmpRoot, `transcode-${videoId}-`));
  try {
    const sourcePath = path.join(work, 'source');
    const outDir = path.join(work, 'out');
    await mkdir(outDir);
    await storage.getToFile('uploads', sourceKey(videoId), sourcePath);

    let info;
    try {
      info = await probe(sourcePath);
    } catch (err) {
      if (err instanceof MediaError) {
        await markFailed(pool, videoId, err.message);
        return;
      }
      throw err;
    }
    await pool.query('update videos set duration_s = $2, width = $3, height = $4 where id = $1', [
      videoId,
      info.durationS,
      info.width,
      info.height,
    ]);

    const rungs = ladder(info.height);
    for (let i = 0; i < rungs.length; i++) await mkdir(path.join(outDir, `v${i}`));

    let lastReport = 0;
    let lastPercent = 0;
    const writes: Promise<unknown>[] = [];
    await runFfmpeg(
      buildHlsArgs(sourcePath, outDir, rungs, info.hasAudio),
      (fraction) => {
        const now = Date.now();
        const percent = Math.min(99, Math.floor(fraction * 100));
        if (now - lastReport < PROGRESS_INTERVAL_MS || percent <= lastPercent) return;
        lastReport = now;
        lastPercent = percent;
        writes.push(
          pool
            .query('update videos set progress = $2 where id = $1 and status = $3', [
              videoId,
              percent,
              'processing',
            ])
            .catch(() => undefined),
        );
      },
      info.durationS,
    );
    await Promise.all(writes);
    await makeSprite(sourcePath, outDir, info.durationS);

    // a delete during the transcode removes the row last; do not recreate its outputs
    const prefix = mediaPrefix(videoId);
    if (!(await videoExists(pool, videoId))) return;
    await storage.deletePrefix('media', prefix);
    await uploadDir(storage, outDir, prefix);

    const ready = await pool.query(
      `update videos set status = 'ready', progress = 100, error = null,
              published_at = case when visibility = 'public'
                                  then coalesce(published_at, now()) else published_at end,
              updated_at = now()
        where id = $1`,
      [videoId],
    );
    if (ready.rowCount !== 1) await storage.deletePrefix('media', prefix);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Job handler: reads `video_id` from the payload and applies the retry/failure policy. */
export async function handleTranscode(job: Job, deps: TranscodeDeps): Promise<void> {
  const videoId = job.payload.video_id;
  if (typeof videoId !== 'string') throw new Error('transcode job has no video_id');
  try {
    await transcodeVideo(videoId, deps);
  } catch (err) {
    if (job.attempts >= MAX_ATTEMPTS) {
      const message = err instanceof Error ? err.message : String(err);
      await markFailed(deps.pool, videoId, message).catch(() => undefined);
    }
    throw err;
  }
}
