'use client';

import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Player } from '@/components/Player';
import { api, errorMessage } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import type { components } from '@/lib/schema';
import { useProgressReporter } from '@/lib/useProgressReporter';

type Video = components['schemas']['Video'];

export default function WatchPage() {
  const { id } = useParams<{ id: string }>();
  const { me } = useAuth();
  const [video, setVideo] = useState<Video | null>(null);
  const [error, setError] = useState<string | null>(null);
  const report = useProgressReporter(id, Boolean(me));

  useEffect(() => {
    api.GET('/api/videos/{id}', { params: { path: { id } } }).then(({ data, error: err }) => {
      if (data) setVideo(data);
      else setError(errorMessage(err, 'Video not found'));
    });
  }, [id, me]);

  if (error)
    return (
      <p role="alert" className="error">
        {error}
      </p>
    );
  if (!video) return <p className="notice">Loading...</p>;
  return (
    <article>
      {video.playback ? (
        <Player
          src={video.playback.hls}
          poster={video.playback.poster}
          thumbnailsVtt={video.playback.thumbnails_vtt}
          startAt={video.resume_at}
          onProgress={report}
        />
      ) : (
        <p className="notice" role="status">
          {video.status === 'failed'
            ? `Processing failed${video.error ? `: ${video.error}` : ''}`
            : `This video is ${video.status}.`}
        </p>
      )}
      <h1>{video.title}</h1>
      <p className="notice">{video.tags.map((tag) => `#${tag}`).join(' ')}</p>
      <p>{video.description}</p>
    </article>
  );
}
