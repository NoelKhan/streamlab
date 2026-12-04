'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { VideoCard } from '@/components/VideoCard';
import { api, errorMessage } from '@/lib/api';
import type { components } from '@/lib/schema';

type Summary = components['schemas']['VideoSummary'];
type Channel = components['schemas']['Channel'];

export default function HomePage() {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState('');
  const [items, setItems] = useState<Summary[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<Channel[]>([]);
  const loading = loadedFor !== active || loadingMore;

  useEffect(() => {
    let cancelled = false;
    api.GET('/api/videos', { params: { query: active ? { q: active } : {} } }).then(({ data, error: err }) => {
      if (cancelled) return;
      if (data) {
        setItems(data.items);
        setCursor(data.next_cursor);
        setError(null);
      } else {
        setError(errorMessage(err, 'Could not load videos'));
      }
      setLoadedFor(active);
    });
    return () => {
      cancelled = true;
    };
  }, [active]);

  async function loadMore() {
    if (!cursor) return;
    setLoadingMore(true);
    const { data, error: err } = await api.GET('/api/videos', {
      params: { query: { ...(active ? { q: active } : {}), cursor } },
    });
    if (data) {
      setItems((prev) => [...prev, ...data.items]);
      setCursor(data.next_cursor);
    } else {
      setError(errorMessage(err, 'Could not load more videos'));
    }
    setLoadingMore(false);
  }

  // There is no public "who is live" listing in the API, so the strip shows the signed-in creator's own live channels.
  useEffect(() => {
    api.GET('/api/me/channels').then(({ data }) => setLive((data ?? []).filter((c) => c.live)));
  }, []);

  function search(event: FormEvent) {
    event.preventDefault();
    setActive(query.trim());
  }

  return (
    <>
      {live.length > 0 && (
        <section aria-labelledby="live-now">
          <h2 id="live-now">Live now</h2>
          <div className="strip">
            {live.map((channel) => (
              <Link key={channel.id} href={`/live/${channel.id}`}>
                <span className="live-badge">LIVE</span>
                {channel.name} · {channel.viewers} watching
              </Link>
            ))}
          </div>
        </section>
      )}
      <h1>Videos</h1>
      <form className="search" role="search" onSubmit={search}>
        <input
          type="search"
          aria-label="Search videos"
          placeholder="Search titles"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="submit">Search</button>
      </form>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!loading && !error && items.length === 0 && <p className="notice">No videos found.</p>}
      <ul className="grid">
        {items.map((video) => (
          <li key={video.id}>
            <VideoCard video={video} />
          </li>
        ))}
      </ul>
      {cursor && (
        <button type="button" className="secondary" disabled={loading} onClick={loadMore}>
          Load more
        </button>
      )}
    </>
  );
}
