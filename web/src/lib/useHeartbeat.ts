'use client';

import { useEffect, useState } from 'react';
import { api } from './api';
import { getViewerId } from './viewer';

const INTERVAL_MS = 10_000;

/** Sends a viewer heartbeat every 10 s and returns the latest viewer count (null until the first answer). */
export function useHeartbeat(channelId: string): number | null {
  const [viewers, setViewers] = useState<number | null>(null);
  useEffect(() => {
    const viewerId = getViewerId();
    let cancelled = false;
    const beat = async () => {
      const { data } = await api.POST('/api/channels/{id}/heartbeat', {
        params: { path: { id: channelId } },
        body: { viewer_id: viewerId },
      });
      if (!cancelled && data) setViewers(data.viewers);
    };
    void beat();
    const timer = setInterval(() => void beat(), INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [channelId]);
  return viewers;
}
