import { writeFile } from 'node:fs/promises';
import { runFfmpeg } from './ffmpeg.js';

export const TILE_W = 160;
export const TILE_H = 90;
export const TILES_PER_ROW = 10;

function vttTime(s: number): string {
  const ms = Math.round(s * 1000);
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3_600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)}.${p(ms % 1000, 3)}`;
}

/** The WebVTT thumbnail track for `count` tiles laid out ten to a row. */
export function buildThumbnailsVtt(count: number, intervalS: number, durationS: number): string {
  const lines = ['WEBVTT', ''];
  for (let i = 0; i < count; i++) {
    const x = (i % TILES_PER_ROW) * TILE_W;
    const y = Math.floor(i / TILES_PER_ROW) * TILE_H;
    const end = i === count - 1 ? Math.max(durationS, i * intervalS + 0.001) : (i + 1) * intervalS;
    lines.push(
      `${vttTime(i * intervalS)} --> ${vttTime(end)}`,
      `sprite.jpg#xywh=${x},${y},${TILE_W},${TILE_H}`,
      '',
    );
  }
  return lines.join('\n');
}

/** Writes sprite.jpg, thumbnails.vtt and poster.jpg (a frame at 10% of the duration) to outDir. */
export async function makeSprite(input: string, outDir: string, durationS: number): Promise<void> {
  const intervalS = Math.max(5, durationS / 100);
  const count = Math.max(1, Math.ceil(durationS / intervalS));
  const rows = Math.ceil(count / TILES_PER_ROW);
  await runFfmpeg(
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-i',
      input,
      '-an',
      '-vf',
      [
        `fps=1/${intervalS}`,
        `scale=${TILE_W}:${TILE_H}:force_original_aspect_ratio=decrease`,
        `pad=${TILE_W}:${TILE_H}:(ow-iw)/2:(oh-ih)/2`,
        'format=yuvj420p', // mjpeg refuses limited-range yuv
        `tile=${TILES_PER_ROW}x${rows}`,
      ].join(','),
      '-frames:v',
      '1',
      '-q:v',
      '5',
      `${outDir}/sprite.jpg`,
    ],
    undefined,
    durationS,
  );
  await writeFile(`${outDir}/thumbnails.vtt`, buildThumbnailsVtt(count, intervalS, durationS));
  await runFfmpeg(
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-ss',
      String(durationS * 0.1),
      '-i',
      input,
      '-an',
      '-frames:v',
      '1',
      '-vf',
      "scale='min(1280,iw)':-2,format=yuvj420p",
      '-q:v',
      '3',
      `${outDir}/poster.jpg`,
    ],
    undefined,
    durationS,
  );
}
