'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import type { components } from '@/lib/schema';

type Channel = components['schemas']['Channel'];
type Ingest = components['schemas']['Ingest'];
type Visibility = components['schemas']['Visibility'];

/** The stream key lives in component state only: never in storage or a URL. */
interface Secret {
  channelName: string;
  ingest: Ingest;
}

const fetchChannels = () => api.GET('/api/me/channels');

export function ChannelManager() {
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [name, setName] = useState('');
  const [recording, setRecording] = useState<Visibility>('private');
  const [secret, setSecret] = useState<Secret | null>(null);
  const [error, setError] = useState<string | null>(null);

  const applyList = useCallback((result: Awaited<ReturnType<typeof fetchChannels>>) => {
    if (result.data) setChannels(result.data);
    else setError(errorMessage(result.error, 'Could not load channels'));
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchChannels().then((result) => {
      if (!cancelled) applyList(result);
    });
    return () => {
      cancelled = true;
    };
  }, [applyList]);

  const load = useCallback(async () => applyList(await fetchChannels()), [applyList]);

  async function create(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const { data, error: err } = await api.POST('/api/channels', {
      body: { name, recording_visibility: recording },
    });
    if (!data) return setError(errorMessage(err, 'Could not create the channel'));
    setSecret({ channelName: data.channel.name, ingest: data.ingest });
    setName('');
    await load();
  }

  async function rotate(channel: Channel) {
    if (!window.confirm(`Rotate the stream key for ${channel.name}? The current key stops working immediately.`))
      return;
    setError(null);
    const { data, error: err } = await api.POST('/api/channels/{id}/rotate-key', {
      params: { path: { id: channel.id } },
    });
    if (!data) return setError(errorMessage(err, 'Could not rotate the key'));
    setSecret({ channelName: channel.name, ingest: data.ingest });
  }

  return (
    <div>
      {secret && (
        <section className="secret" aria-label="Stream key">
          <h2>Stream key for {secret.channelName}</h2>
          <p className="notice">This is the only time the key is shown. Copy it into your encoder now.</p>
          <p>
            Server: <code>{secret.ingest.server}</code>
          </p>
          <p>
            Stream key: <code>{secret.ingest.key}</code>
          </p>
          <button type="button" onClick={() => setSecret(null)}>
            I have saved it
          </button>
        </section>
      )}
      <h2>New channel</h2>
      <form className="form" onSubmit={create}>
        <label>
          Channel name
          <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} />
        </label>
        <label>
          Recording visibility
          <select value={recording} onChange={(e) => setRecording(e.target.value as Visibility)}>
            <option value="private">Private</option>
            <option value="unlisted">Unlisted</option>
            <option value="public">Public</option>
          </select>
        </label>
        <button type="submit">Create channel</button>
      </form>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <h2>Your channels</h2>
      {channels === null ? (
        <p className="notice">Loading...</p>
      ) : channels.length === 0 ? (
        <p className="notice">No channels yet.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>State</th>
              <th>Viewers</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {channels.map((channel) => (
              <tr key={channel.id}>
                <td>
                  <Link href={`/live/${channel.id}`}>{channel.name}</Link>
                </td>
                <td>{channel.live ? 'Live' : 'Offline'}</td>
                <td>{channel.viewers}</td>
                <td>
                  <button
                    type="button"
                    className="secondary"
                    aria-label={`Rotate key for ${channel.name}`}
                    onClick={() => rotate(channel)}
                  >
                    Rotate key
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
