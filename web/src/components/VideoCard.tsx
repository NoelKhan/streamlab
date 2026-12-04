import Link from 'next/link';
import { formatDuration } from '@/lib/format';
import type { components } from '@/lib/schema';

type Summary = components['schemas']['VideoSummary'];
export type CardVideo = Pick<Summary, 'id' | 'title' | 'duration_s'> & {
  poster?: string | null;
  status?: components['schemas']['VideoStatus'];
  progress?: number;
};

const BUSY = new Set(['uploaded', 'processing']);

export function VideoCard({ video, href }: { video: CardVideo; href?: string }) {
  const busy = video.status !== undefined && BUSY.has(video.status);
  return (
    <article className="card">
      <Link href={href ?? `/watch/${video.id}`} className="card-link">
        <div className="thumb">
          {video.poster ? (
            // eslint-disable-next-line @next/next/no-img-element -- posters are served by object storage
            <img src={video.poster} alt="" loading="lazy" />
          ) : (
            <div className="thumb-empty" aria-hidden />
          )}
          {video.duration_s !== null && <span className="duration">{formatDuration(video.duration_s)}</span>}
          {busy && <span className="badge">Processing{video.progress ? ` ${video.progress}%` : ''}</span>}
          {video.status === 'failed' && <span className="badge badge-bad">Failed</span>}
          {video.status === 'draft' && <span className="badge">Draft</span>}
        </div>
        <h3>{video.title}</h3>
      </Link>
    </article>
  );
}
