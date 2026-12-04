import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MAX_ATTEMPTS, MAX_ERROR_LENGTH, type Job } from '../jobs/queue.js';
import { sourceKey } from '../storage.js';
import { runFfmpeg } from './ffmpeg.js';
import { transcodeVideo, type TranscodeDeps } from './transcode.js';

export interface FinalizeDeps extends TranscodeDeps {
  /** Host side of MediaMTX's `/recordings` mount; files live in `live/<channelId>/`. */
  recordingsDir: string;
  /** Replaceable in tests; defaults to the Task 7 pipeline. */
  transcode?: (videoId: string) => Promise<void>;
}

/** Recording start times may differ a little from the ready/not-ready hook times. */
export const WINDOW_SLACK_MS = 5000;

// MediaMTX recordPath is `/recordings/%path/%Y-%m-%d_%H-%M-%S-%f` plus the format's extension;
// %f is microseconds and the container runs in UTC.
const RECORDING_RE = /^(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-(\d\d)-(\d{6})\.mp4$/;

/** Start time encoded in a recording file name, or null when the name is not a recording. */
export function parseRecordingTime(name: string): Date | null {
  const m = RECORDING_RE.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi, s, us] = m.slice(1).map(Number) as number[] as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return new Date(Date.UTC(y, mo - 1, d, h, mi, s, Math.floor(us / 1000)));
}

interface SessionRow {
  id: string;
  channel_id: string;
  started_at: Date;
  ended_at: Date | null;
  video_id: string | null;
  finalized_at: Date | null;
  owner_id: string;
  name: string;
  recording_visibility: 'private' | 'unlisted' | 'public';
}

async function recordingsInWindow(dir: string, from: Date, to: Date): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const lo = from.getTime() - WINDOW_SLACK_MS;
  const hi = to.getTime() + WINDOW_SLACK_MS;
  return names
    .flatMap((name) => {
      const t = parseRecordingTime(name)?.getTime();
      return t !== undefined && t >= lo && t <= hi ? [{ name, t }] : [];
    })
    .sort((a, b) => a.t - b.t)
    .map((f) => path.join(dir, f.name));
}

function localTitle(name: string, startedAt: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  const d = startedAt;
  const when = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return `${name} — ${when}`;
}

function concatListEntry(file: string): string {
  return `file '${file.replaceAll("'", "'\\''")}'`;
}

async function concatToMp4(
  files: string[],
  out: string,
  listPath: string,
  durationS: number,
): Promise<void> {
  await writeFile(listPath, files.map(concatListEntry).join('\n') + '\n');
  await runFfmpeg(
    [
      ...['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', listPath],
      ...['-c', 'copy', '-movflags', '+faststart', out],
    ],
    undefined,
    durationS,
  );
}

async function markFinalized(pool: FinalizeDeps['pool'], sessionId: string): Promise<void> {
  await pool.query('update live_sessions set finalized_at = now() where id = $1', [sessionId]);
}

/**
 * Turns one ended live session into a video: concatenates its recording segments, creates the
 * `origin='live'` video, transcodes it, and deletes the segments only once the video is ready.
 * Safe to re-run: an existing video is reused, and a ready one is never transcoded again.
 */
export async function handleFinalize(job: Job, deps: FinalizeDeps): Promise<void> {
  try {
    await finalizeSession(job, deps);
  } catch (err) {
    // the last attempt failed: the recording's video must not stay in a working state
    if (job.attempts >= MAX_ATTEMPTS && typeof job.payload.live_session_id === 'string') {
      await failVideoOfSession(deps.pool, job.payload.live_session_id, err).catch(() => undefined);
    }
    throw err;
  }
}

async function failVideoOfSession(
  pool: FinalizeDeps['pool'],
  sessionId: string,
  err: unknown,
): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  await pool.query(
    `update videos set status = 'failed', error = $2, updated_at = now()
      where live_session_id = $1 and status in ('draft', 'uploaded', 'processing')`,
    [sessionId, message.replaceAll('\0', '').slice(0, MAX_ERROR_LENGTH)],
  );
}

async function finalizeSession(job: Job, deps: FinalizeDeps): Promise<void> {
  const sessionId = job.payload.live_session_id;
  if (typeof sessionId !== 'string') throw new Error('finalize job has no live_session_id');
  const { pool, storage } = deps;
  const transcode = deps.transcode ?? ((id: string) => transcodeVideo(id, deps));

  const found = await pool.query<SessionRow>(
    `select s.id, s.channel_id, s.started_at, s.ended_at, s.video_id, s.finalized_at,
            c.owner_id, c.name, c.recording_visibility
       from live_sessions s join channels c on c.id = s.channel_id
      where s.id = $1`,
    [sessionId],
  );
  const session = found.rows[0];
  if (!session?.ended_at) return; // gone with its channel, or still live
  if (session.finalized_at) return;

  const dir = path.join(deps.recordingsDir, 'live', session.channel_id);
  const files = await recordingsInWindow(dir, session.started_at, session.ended_at);
  const removeFiles = async (): Promise<void> => {
    await Promise.all(files.map((f) => rm(f, { force: true })));
  };

  const existing = await pool.query<{ id: string; status: string }>(
    `select id, status from videos where live_session_id = $1 or id = $2::uuid
      order by (id = $2::uuid) desc nulls last limit 1`,
    [session.id, session.video_id],
  );
  let video = existing.rows[0];

  if (video?.status === 'ready') {
    await pool.query('update live_sessions set video_id = $2 where id = $1 and video_id is null', [
      session.id,
      video.id,
    ]);
    await removeFiles();
    await markFinalized(pool, session.id);
    return;
  }

  if (!video || video.status === 'draft') {
    if (files.length === 0) {
      await markFinalized(pool, session.id); // nothing was recorded; nothing to publish
      return;
    }
    await mkdir(deps.tmpRoot, { recursive: true });
    const work = await mkdtemp(path.join(deps.tmpRoot, `finalize-${session.id}-`));
    try {
      const out = path.join(work, 'recording.mp4');
      const sessionS = (session.ended_at.getTime() - session.started_at.getTime()) / 1000;
      await concatToMp4(files, out, path.join(work, 'list.txt'), sessionS);
      const id = video?.id ?? randomUUID();
      if (!video) {
        await pool.query(
          `insert into videos (id, owner_id, title, visibility, origin, live_session_id, source_key)
           values ($1, $2, $3, $4, 'live', $5, $6)`,
          [
            id,
            session.owner_id,
            localTitle(session.name, session.started_at),
            session.recording_visibility,
            session.id,
            sourceKey(id),
          ],
        );
      }
      await storage.putFile('uploads', sourceKey(id), out, 'video/mp4');
      await pool.query(`update videos set status = 'uploaded', updated_at = now() where id = $1`, [
        id,
      ]);
      video = { id, status: 'uploaded' };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  await pool.query('update live_sessions set video_id = $2 where id = $1', [session.id, video.id]);
  await transcode(video.id);
  const done = await pool.query<{ status: string; error: string | null }>(
    'select status, error from videos where id = $1',
    [video.id],
  );
  const result = done.rows[0];
  if (result?.status !== 'ready') {
    // keep the recordings; the job's retry policy decides what happens next
    throw new Error(
      `transcode of live recording did not finish: ${result?.status ?? 'missing'} ${result?.error ?? ''}`.trim(),
    );
  }
  await removeFiles();
  await markFinalized(pool, session.id);
}
