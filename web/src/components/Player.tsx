'use client';

import Hls from 'hls.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { findCue, parseThumbnailsVtt, type ThumbCue } from '@/lib/thumbnails';

export interface PlayerProps {
  src: string;
  poster?: string | null;
  thumbnailsVtt?: string | null;
  startAt?: number;
  /** A live stream: a missing manifest at stream start is retried instead of failing. */
  live?: boolean;
  /** Called with the playback position on `timeupdate` ('tick') and when playback pauses or ends ('pause'). */
  onProgress?: (positionS: number, reason: 'tick' | 'pause') => void;
}

const LIVE_RETRY_MS = 2000;
const LIVE_MAX_RETRIES = 15;

export function Player({ src, poster, thumbnailsVtt, startAt, live, onProgress }: PlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const onProgressRef = useRef(onProgress);
  const startAtRef = useRef(startAt);
  const readyRef = useRef(false); // manifest/metadata is loaded, so currentTime can be set
  const touchedRef = useRef(false); // the user has started playing or seeking
  const appliedRef = useRef<number | null>(null);
  const [levels, setLevels] = useState<string[]>([]);
  const [level, setLevel] = useState(-1);
  const [failed, setFailed] = useState(false);
  const [cues, setCues] = useState<ThumbCue[]>([]);
  const [position, setPosition] = useState(0);
  const [preview, setPreview] = useState<{ cue: ThumbCue; left: number } | null>(null);

  useEffect(() => {
    onProgressRef.current = onProgress;
  });

  // The saved position can arrive after the stream is ready (it comes with the signed-in video read).
  // Apply it once, as long as the user has not started playing or seeking themselves.
  const applyStart = useCallback(() => {
    const video = videoRef.current;
    const at = startAtRef.current;
    if (!video || !readyRef.current || touchedRef.current || appliedRef.current !== null) return;
    if (at && at > 0) {
      appliedRef.current = at;
      video.currentTime = at;
    }
  }, []);

  useEffect(() => {
    startAtRef.current = startAt;
    applyStart();
  }, [startAt, applyStart]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    readyRef.current = false;
    touchedRef.current = false;
    appliedRef.current = null;
    setFailed(false);
    const markReady = () => {
      readyRef.current = true;
      applyStart();
    };
    if (Hls.isSupported()) {
      const hls = new Hls();
      hlsRef.current = hls;
      let mediaRecovered = false;
      let networkRecovered = false;
      let liveRetries = 0;
      let parsed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        parsed = true;
        liveRetries = 0;
        setLevels(hls.levels.map((l) => `${l.height}p`));
        markReady();
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          // Before any level exists startLoad() cannot re-request a failed manifest: load the source again.
          const manifestFailed =
            !parsed ||
            data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
            data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT;
          const retry = () => (manifestFailed ? hls.loadSource(src) : hls.startLoad());
          if (live && liveRetries < LIVE_MAX_RETRIES) {
            // A live manifest 404s until the first segments exist: keep retrying.
            liveRetries++;
            timer = setTimeout(retry, LIVE_RETRY_MS);
            return;
          }
          if (!live && !networkRecovered) {
            networkRecovered = true;
            retry();
            return;
          }
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecovered) {
          mediaRecovered = true;
          hls.recoverMediaError();
          return;
        }
        setFailed(true);
      });
      hls.loadSource(src);
      hls.attachMedia(video);
      return () => {
        clearTimeout(timer);
        hls.destroy();
        hlsRef.current = null;
        setLevels([]);
        setLevel(-1);
      };
    }
    // Native HLS (Safari): the element parses the manifest itself.
    video.src = src;
    video.addEventListener('loadedmetadata', markReady, { once: true });
    return () => {
      video.removeEventListener('loadedmetadata', markReady);
      video.removeAttribute('src');
    };
  }, [src, live, applyStart]);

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
        onPlay={() => {
          touchedRef.current = true;
        }}
        onSeeking={(e) => {
          // Our own start seek lands on the applied position; anything else is the user.
          if (appliedRef.current === null || Math.abs(e.currentTarget.currentTime - appliedRef.current) > 0.5) {
            touchedRef.current = true;
          }
        }}
        onTimeUpdate={() => report('tick')}
        onPause={() => report('pause')}
        onEnded={() => report('pause')}
      />
      {failed && (
        <p role="alert" className="error">
          This stream could not be played. Reload the page to try again.
        </p>
      )}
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
