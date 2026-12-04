'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import { CreatorOnly } from '@/components/CreatorOnly';
import { api, errorMessage } from '@/lib/api';
import type { components } from '@/lib/schema';

type Video = components['schemas']['Video'];
type Visibility = components['schemas']['Visibility'];

function EditVideo() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [video, setVideo] = useState<Video | null>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [tags, setTags] = useState('');
  const [visibility, setVisibility] = useState<Visibility>('private');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.GET('/api/videos/{id}', { params: { path: { id } } }).then(({ data, error: err }) => {
      if (!data) return setError(errorMessage(err, 'Video not found'));
      setVideo(data);
      setTitle(data.title);
      setDescription(data.description);
      setTags(data.tags.join(', '));
      setVisibility(data.visibility);
    });
  }, [id]);

  async function save(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setMessage(null);
    const { data, error: err } = await api.PATCH('/api/videos/{id}', {
      params: { path: { id } },
      body: {
        title,
        description,
        tags: tags
          .split(',')
          .map((tag) => tag.trim())
          .filter(Boolean),
        visibility,
      },
    });
    if (!data) return setError(errorMessage(err, 'Could not save'));
    setVideo(data);
    setMessage('Saved.');
  }

  async function remove() {
    if (!window.confirm('Delete this video and its files? This cannot be undone.')) return;
    const { error: err, response } = await api.DELETE('/api/videos/{id}', { params: { path: { id } } });
    if (err || !response.ok) return setError(errorMessage(err, 'Could not delete'));
    router.push('/studio');
  }

  if (!video)
    return error ? (
      <p role="alert" className="error">
        {error}
      </p>
    ) : (
      <p className="notice">Loading...</p>
    );
  return (
    <>
      <h1>Edit video</h1>
      <p className="notice">
        Status: {video.status}
        {video.status === 'ready' && (
          <>
            {' '}
            · <Link href={`/watch/${video.id}`}>Watch</Link>
          </>
        )}
      </p>
      <form className="form" onSubmit={save}>
        <label>
          Title
          <input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={200} />
        </label>
        <label>
          Description
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} maxLength={5000} />
        </label>
        <label>
          Tags (comma separated)
          <input value={tags} onChange={(e) => setTags(e.target.value)} />
        </label>
        <label>
          Visibility
          <select value={visibility} onChange={(e) => setVisibility(e.target.value as Visibility)}>
            <option value="private">Private</option>
            <option value="unlisted">Unlisted</option>
            <option value="public">Public</option>
          </select>
        </label>
        {message && <p role="status">{message}</p>}
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <div className="row">
          <button type="submit">Save</button>
          <button type="button" className="danger" onClick={remove}>
            Delete video
          </button>
        </div>
      </form>
    </>
  );
}

export default function EditVideoPage() {
  return (
    <CreatorOnly>
      <EditVideo />
    </CreatorOnly>
  );
}
