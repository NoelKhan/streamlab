import { spawn } from 'node:child_process';
import path from 'node:path';

/** The input is not usable media; retrying cannot help. */
export class MediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaError';
  }
}

export interface ProbeResult {
  durationS: number;
  width: number;
  height: number;
  hasAudio: boolean;
  hasVideo: boolean;
}

export interface Rung {
  height: number;
  videoKbps: number;
}

const FFMPEG = process.env.FFMPEG_PATH ?? 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH ?? 'ffprobe';
const STDERR_TAIL = 1500;

/** ffmpeg output can contain NUL bytes, which Postgres text rejects. */
export function cleanText(text: string): string {
  return text.replaceAll('\0', '');
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

const PROBE_TIMEOUT_MS = 30_000;
const MIN_FFMPEG_TIMEOUT_MS = 120_000;
const TIMEOUT_DURATION_FACTOR = 10;

/** Wall-clock limit for an ffmpeg run: max(120 s, 10x the media duration). */
export function ffmpegTimeoutMs(durationS?: number): number {
  const scaled = durationS && durationS > 0 ? durationS * 1000 * TIMEOUT_DURATION_FACTOR : 0;
  return Math.max(MIN_FFMPEG_TIMEOUT_MS, scaled);
}

/**
 * Spawns a process. After `timeoutMs` it is killed with SIGKILL and the promise rejects with a
 * plain Error (not a MediaError), so the job's retry policy applies.
 */
function run(
  cmd: string,
  args: string[],
  timeoutMs: number,
  onStdout?: (chunk: string) => void,
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c: string) => {
      if (onStdout) onStdout(c);
      else stdout += c;
    });
    child.stderr.setEncoding('utf8').on('data', (c: string) => {
      stderr = (stderr + c).slice(-8192);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`${path.basename(cmd)} timed out after ${Math.round(timeoutMs / 1000)}s`));
      } else {
        resolve({ code, stdout, stderr });
      }
    });
  });
}

interface ProbeStream {
  codec_type?: string;
  width?: number;
  height?: number;
  tags?: { rotate?: string };
  side_data_list?: { rotation?: number }[];
  disposition?: { attached_pic?: number };
}

export async function probe(file: string): Promise<ProbeResult> {
  const res = await run(
    FFPROBE,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
    PROBE_TIMEOUT_MS,
  );
  if (res.code !== 0) {
    throw new MediaError(`unreadable media: ${cleanText(res.stderr).trim().slice(-300)}`);
  }
  let data: { streams?: ProbeStream[]; format?: { duration?: string } };
  try {
    data = JSON.parse(res.stdout) as typeof data;
  } catch {
    throw new MediaError('unreadable media: ffprobe returned no data');
  }
  const streams = data.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!video) throw new MediaError('no video stream');
  let width = video.width ?? 0;
  let height = video.height ?? 0;
  const rotation = Math.abs(
    Number(
      video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ??
        video.tags?.rotate ??
        0,
    ),
  );
  if (rotation % 180 === 90) [width, height] = [height, width];
  const durationS = Number(data.format?.duration);
  if (!(width > 0 && height > 0)) throw new MediaError('video stream has no dimensions');
  if (!Number.isFinite(durationS) || durationS <= 0) throw new MediaError('video has no duration');
  return {
    durationS,
    width,
    height,
    hasAudio: streams.some((s) => s.codec_type === 'audio'),
    hasVideo: true,
  };
}

const LADDER: Rung[] = [
  { height: 1080, videoKbps: 5000 },
  { height: 720, videoKbps: 2800 },
  { height: 480, videoKbps: 1400 },
  { height: 360, videoKbps: 800 },
];

/** Rungs no taller than the source; below 360 a single rung at the source height (made even). */
export function ladder(height: number): Rung[] {
  if (height < 360) return [{ height: Math.max(2, height - (height % 2)), videoKbps: 800 }];
  return LADDER.filter((r) => r.height <= height);
}

export function buildHlsArgs(
  input: string,
  outDir: string,
  rungs: Rung[],
  hasAudio: boolean,
): string[] {
  const n = rungs.length;
  const split = `[0:v]split=${n}${rungs.map((_, i) => `[s${i}]`).join('')}`;
  const scales = rungs.map((r, i) => `[s${i}]scale=-2:${r.height}[v${i}]`);
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    '-i',
    input,
    '-filter_complex',
    [split, ...scales].join(';'),
  ];
  rungs.forEach((_, i) => args.push('-map', `[v${i}]`));
  if (hasAudio) rungs.forEach(() => args.push('-map', '0:a:0'));
  args.push(
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-profile:v',
    'high',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '48',
    '-keyint_min',
    '48',
    '-sc_threshold',
    '0',
  );
  rungs.forEach((r, i) => {
    args.push(
      `-b:v:${i}`,
      `${r.videoKbps}k`,
      `-maxrate:v:${i}`,
      `${Math.round(r.videoKbps * 1.07)}k`,
      `-bufsize:v:${i}`,
      `${Math.round(r.videoKbps * 1.5)}k`,
    );
  });
  if (hasAudio) args.push('-c:a', 'aac', '-b:a', '128k', '-ac', '2');
  const varMap = rungs.map((_, i) => (hasAudio ? `v:${i},a:${i}` : `v:${i}`)).join(' ');
  args.push(
    '-f',
    'hls',
    '-hls_time',
    '4',
    '-hls_playlist_type',
    'vod',
    '-hls_segment_type',
    'fmp4',
    '-master_pl_name',
    'master.m3u8',
    '-var_stream_map',
    varMap,
    '-hls_segment_filename',
    `${outDir}/v%v/seg_%05d.m4s`,
    '-progress',
    'pipe:1',
    `${outDir}/v%v/index.m3u8`,
  );
  return args;
}

/**
 * Runs ffmpeg. `onProgress` gets the fraction done (0..1) from `-progress` output, which needs
 * `durationS`. Rejects with the stderr tail on a non-zero exit, and after `timeoutMs` (default
 * from `durationS`, see ffmpegTimeoutMs) once the process has been killed.
 */
export async function runFfmpeg(
  args: string[],
  onProgress?: (fraction: number) => void,
  durationS?: number,
  timeoutMs: number = ffmpegTimeoutMs(durationS),
): Promise<void> {
  let pending = '';
  const onStdout = (chunk: string): void => {
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      const m = /^out_time_us=(\d+)/.exec(line);
      if (m && onProgress && durationS && durationS > 0) {
        onProgress(Math.min(1, Number(m[1]) / 1e6 / durationS));
      }
    }
  };
  const res = await run(FFMPEG, args, timeoutMs, onStdout);
  if (res.code !== 0) {
    const tail = cleanText(res.stderr).trim().slice(-STDERR_TAIL);
    throw new Error(`ffmpeg exited with code ${res.code}: ${tail}`);
  }
}
