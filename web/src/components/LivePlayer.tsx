'use client';

import { Player } from './Player';
import { useHeartbeat } from '@/lib/useHeartbeat';

interface Props {
  channelId: string;
  src: string | null;
  /** Count from the channel read, shown until the first heartbeat answers. */
  viewers: number;
}

export function LivePlayer({ channelId, src, viewers }: Props) {
  const beatViewers = useHeartbeat(channelId);
  const count = beatViewers ?? viewers;
  return (
    <div>
      {src ? (
        <Player src={src} live />
      ) : (
        <div className="offline" role="status">
          This channel is offline.
        </div>
      )}
      <p className="live-meta">
        {src && <span className="live-badge">LIVE</span>}
        <span aria-live="polite">
          {count} {count === 1 ? 'viewer' : 'viewers'}
        </span>
      </p>
    </div>
  );
}
