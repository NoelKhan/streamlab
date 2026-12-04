import { describe, expect, it } from 'vitest';
import { findCue, parseThumbnailsVtt } from './thumbnails';

const vtt = `WEBVTT

00:00:00.000 --> 00:00:05.000
sprite.jpg#xywh=0,0,160,90

00:00:05.000 --> 00:00:10.000
sprite.jpg#xywh=160,0,160,90
`;

describe('thumbnails vtt', () => {
  it('parses cues and resolves the sprite relative to the vtt url', () => {
    const cues = parseThumbnailsVtt(vtt, 'http://h/m/videos/1/thumbnails.vtt');
    expect(cues).toEqual([
      { start: 0, end: 5, url: 'http://h/m/videos/1/sprite.jpg', x: 0, y: 0, w: 160, h: 90 },
      { start: 5, end: 10, url: 'http://h/m/videos/1/sprite.jpg', x: 160, y: 0, w: 160, h: 90 },
    ]);
    expect(findCue(cues, 7)?.x).toBe(160);
    expect(findCue(cues, 99)).toBeUndefined();
  });
});
