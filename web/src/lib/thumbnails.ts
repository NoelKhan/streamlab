export interface ThumbCue {
  start: number;
  end: number;
  url: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

function seconds(stamp: string): number {
  const parts = stamp.split(':').map(Number);
  return parts.reduce((acc, part) => acc * 60 + part, 0);
}

/** Parses a WebVTT thumbnail track (`sprite.jpg#xywh=x,y,w,h` cues); sprite urls resolve against the track url. */
export function parseThumbnailsVtt(text: string, vttUrl: string): ThumbCue[] {
  const cues: ThumbCue[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const timing = /^(\S+) --> (\S+)/.exec(lines[i] ?? '');
    const target = /^(.+)#xywh=(\d+),(\d+),(\d+),(\d+)/.exec(lines[i + 1] ?? '');
    if (!timing?.[1] || !timing[2] || !target?.[1]) continue;
    cues.push({
      start: seconds(timing[1]),
      end: seconds(timing[2]),
      url: new URL(target[1], vttUrl).toString(),
      x: Number(target[2]),
      y: Number(target[3]),
      w: Number(target[4]),
      h: Number(target[5]),
    });
  }
  return cues;
}

export function findCue(cues: ThumbCue[], time: number): ThumbCue | undefined {
  return cues.find((cue) => time >= cue.start && time < cue.end);
}
