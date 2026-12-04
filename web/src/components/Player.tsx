'use client';

import Hls from 'hls.js';
import { useEffect, useRef, useState } from 'react';
import { findCue, parseThumbnailsVtt, type ThumbCue } from '@/lib/thumbnails';

export interface PlayerProps {
  src: string;
  poster?: string | null;
  thumbnailsVtt?: string | null;
  startAt?: number;
  /** Called with the playback position on `timeupdate` ('tick') and when playback pauses or ends ('pause'). */
  onProgress?: (positionS: number, reason: 'tick' | 'pause') => void;
}

export function Player({ src, poster, thumbnailsVtt, startAt, onProgress }: PlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const onProgressRef = useRef(onProgress);
  const [levels, setLevels] = useState<string[]>([]);
  const [level, setLevel] = useState(-1);
  const [cues, setCues] = useState<ThumbCue[]>([]);
  const [position, setPosition] = useState(0);
  const [preview, setPreview] = useState<{ cue: ThumbCue; left: number } | null>(null);

  useEffect(() => {
    onProgressRef.current = onProgress;
  });

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const seekToStart = () => {
      if (startAt && startAt > 0) video.currentTime = startAt;
    };
    if (Hls.isSupported()) {
      const hls = new Hls();
      hlsRef.current = hls;
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        setLevels(hls.levels.map((l) => `${l.height}p`));
        seekToStart();
      });
      hls.loadSource(src);
      hls.attachMedia(video);
      return () => {
        hls.destroy();
        hlsRef.current = null;
        setLevels([]);
        setLevel(-1);
      };
    }
    // Native HLS (Safari): the element parses the manifest itself.
    video.src = src;
    video.addEventListener('loadedmetadata', seekToStart, { once: true });
    return () => {
      video.removeEventListener('loadedmetadata', seekToStart);
      video.removeAttribute('src');
    };
    // startAt is only the initial position; changing it must not reload the stream.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  useEffect(() => {
    if (!thumbnailsVtt) return;
    let cancelled = false;
    fetch(thumbnailsVtt)
      .then((res) => (res.ok ? res.text() : ''))
      .then((text) => {
        if (!cancelled) setCues(parseThumbnailsVtt(text, thumbnailsVtt));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [thumbnailsVtt]);

  const report = (reason: 'tick' | 'pause') => {
    const video = videoRef.current;
    if (!video) return;
    if (Number.isFinite(video.duration) && video.duration > 0) setPosition(video.currentTime / video.duration);
    onProgressRef.current?.(video.currentTime, reason);
  };

  function hoverSeekBar(event: React.MouseEvent<HTMLInputElement>) {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration) || cues.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const fraction = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const cue = findCue(cues, fraction * video.duration);
    setPreview(cue ? { cue, left: fraction * 100 } : null);
  }

  return (
    <div className="player">
      <video
        ref={videoRef}
        poster={poster ?? undefined}
        controls
        playsInline
        onTimeUpdate={() => report('tick')}
        onPause={() => report('pause')}
        onEnded={() => report('pause')}
      />
      {(levels.length > 0 || cues.length > 0) && (
        <div className="player-bar">
          {levels.length > 0 && (
            <label>
              Quality
              <select
                value={level}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setLevel(next);
                  if (hlsRef.current) hlsRef.current.currentLevel = next;
                }}
              >
                <option value={-1}>Auto</option>
                {levels.map((name, index) => (
                  <option key={name + index} value={index}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {cues.length > 0 && (
            <div className="seek">
              {preview && (
                <div
                  className="seek-preview"
                  aria-hidden
                  style={{
                    left: `${preview.left}%`,
                    width: preview.cue.w,
                    height: preview.cue.h,
                    backgroundImage: `url(${preview.cue.url})`,
                    backgroundPosition: `-${preview.cue.x}px -${preview.cue.y}px`,
                  }}
                />
              )}
              <input
                type="range"
                aria-label="Seek"
                min={0}
                max={1000}
                value={Math.round(position * 1000)}
                onMouseMove={hoverSeekBar}
                onMouseLeave={() => setPreview(null)}
                onChange={(e) => {
                  const video = videoRef.current;
                  if (video && Number.isFinite(video.duration))
                    video.currentTime = (Number(e.target.value) / 1000) * video.duration;
                }}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
