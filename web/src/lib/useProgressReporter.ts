'use client';

import { useCallback, useEffect, useRef } from 'react';
import { api } from './api';

const INTERVAL_MS = 10_000;

/**
 * Saves the playback position every 10 s while it changes, and immediately on pause and when the page is
 * hidden or unloaded. The progress endpoint is PUT-only (sendBeacon can only POST), so the unload path
 * uses a keepalive fetch through the same client.
 */
export function useProgressReporter(videoId: string, enabled: boolean) {
  const latest = useRef<number | null>(null);
  const sent = useRef<number | null>(null);
  const inflight = useRef<number | null>(null);

  const flush = useCallback(
    (keepalive = false) => {
      const position = latest.current;
      if (!enabled || position === null || position === sent.current || position === inflight.current) return;
      inflight.current = position;
      // Only a saved position counts as sent, so a failed save is retried on the next flush.
      void api
        .PUT('/api/videos/{id}/progress', {
          params: { path: { id: videoId } },
          body: { position_s: position },
          ...(keepalive ? { keepalive: true } : {}),
        })
        .then((res) => {
          if (!res.error) sent.current = position;
        })
        .catch(() => undefined)
        .finally(() => {
          inflight.current = null;
        });
    },
    [enabled, videoId]
  );

  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => flush(), INTERVAL_MS);
    const onHide = () => flush(true);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush(true);
    };
    window.addEventListener('pagehide', onHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(timer);
      window.removeEventListener('pagehide', onHide);
      document.removeEventListener('visibilitychange', onVisibility);
      flush(true);
    };
  }, [enabled, flush]);

  return useCallback(
    (positionS: number, reason: 'tick' | 'pause') => {
      latest.current = positionS;
      if (reason === 'pause') flush();
    },
    [flush]
  );
}
