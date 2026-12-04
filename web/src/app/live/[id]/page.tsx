'use client';

import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { LivePlayer } from '@/components/LivePlayer';
import { api, errorMessage } from '@/lib/api';
import type { components } from '@/lib/schema';

type Channel = components['schemas']['Channel'];

export default function LivePage() {
  const { id } = useParams<{ id: string }>();
  const [channel, setChannel] = useState<Channel | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const { data, error: err } = await api.GET('/api/channels/{id}', { params: { path: { id } } });
      if (cancelled) return;
      if (data) setChannel(data);
      else setError(errorMessage(err, 'Channel not found'));
    };
    void load();
    // Re-read so the page notices the stream going live or offline.
    const timer = setInterval(() => void load(), 10_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [id]);

  if (error)
    return (
      <p role="alert" className="error">
        {error}
      </p>
    );
  if (!channel) return <p className="notice">Loading...</p>;
  return (
    <article>
      <h1>{channel.name}</h1>
      <LivePlayer
        channelId={channel.id}
        src={channel.live ? (channel.playback?.hls ?? null) : null}
        viewers={channel.viewers}
      />
    </article>
  );
}
