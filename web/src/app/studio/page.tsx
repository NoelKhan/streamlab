'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { CreatorOnly } from '@/components/CreatorOnly';
import { UploadForm } from '@/components/UploadForm';
import { VideoCard } from '@/components/VideoCard';
import { api, errorMessage } from '@/lib/api';
import type { components } from '@/lib/schema';

type Video = components['schemas']['Video'];

const POLL_MS = 2000;
const BUSY = new Set(['uploaded', 'processing']);

const fetchMine = () => api.GET('/api/me/videos');

function MyVideos() {
  const [videos, setVideos] = useState<Video[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const applyList = useCallback((result: Awaited<ReturnType<typeof fetchMine>>) => {
    if (result.data) setVideos(result.data);
    else setError(errorMessage(result.error, 'Could not load your videos'));
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchMine().then((result) => {
      if (!cancelled) applyList(result);
    });
    return () => {
      cancelled = true;
    };
  }, [applyList]);

  const load = useCallback(async () => applyList(await fetchMine()), [applyList]);

  // Poll every 2 s only while something is still being processed.
  const anyBusy = videos?.some((video) => BUSY.has(video.status)) ?? false;
  useEffect(() => {
    if (!anyBusy) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [anyBusy, load]);

  return (
    <>
      <h1>Studio</h1>
      <h2>Upload a video</h2>
      <UploadForm onUploaded={() => void load()} />
      <h2>Your videos</h2>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {videos === null ? (
        <p className="notice">Loading...</p>
      ) : videos.length === 0 ? (
        <p className="notice">You have not uploaded anything yet.</p>
      ) : (
        <ul className="grid">
          {videos.map((video) => (
            <li key={video.id}>
              <VideoCard
                video={{ ...video, poster: video.playback?.poster ?? null }}
                href={`/studio/videos/${video.id}`}
              />
              <p className="notice">
                {video.visibility} · {video.status}
                {BUSY.has(video.status) && (
                  <progress value={video.progress} max={100} aria-label={`Processing ${video.title}`} />
                )}
              </p>
            </li>
          ))}
        </ul>
      )}
      <p>
        <Link href="/studio/live">Manage live channels</Link>
      </p>
    </>
  );
}

export default function StudioPage() {
  return (
    <CreatorOnly>
      <MyVideos />
    </CreatorOnly>
  );
}
