'use client';

import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import { putFile as defaultPutFile, type UploadTarget } from '@/lib/upload';

export const MAX_UPLOAD_BYTES = 2147483648;

type Visibility = 'private' | 'unlisted' | 'public';

interface Props {
  onUploaded?: (videoId: string) => void;
  putFile?: (target: UploadTarget, file: File, onProgress: (fraction: number) => void) => Promise<void>;
}

export function UploadForm({ onUploaded, putFile = defaultPutFile }: Props) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [tags, setTags] = useState('');
  const [visibility, setVisibility] = useState<Visibility>('private');
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = progress !== null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    if (!file) return setError('Choose a video file first.');
    if (file.size > MAX_UPLOAD_BYTES) return setError('That file is over the 2 GB limit.');
    setProgress(0);
    try {
      const created = await api.POST('/api/videos', {
        body: {
          title,
          description,
          tags: tags
            .split(',')
            .map((tag) => tag.trim())
            .filter(Boolean),
          visibility,
          size_bytes: file.size,
        },
      });
      if (!created.data) throw new Error(errorMessage(created.error, 'Could not start the upload'));
      const { video, upload } = created.data;
      await putFile(upload, file, setProgress);
      const done = await api.POST('/api/videos/{id}/upload-complete', { params: { path: { id: video.id } } });
      if (done.error) throw new Error(errorMessage(done.error, 'Could not finish the upload'));
      setTitle('');
      setDescription('');
      setTags('');
      setFile(null);
      onUploaded?.(video.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Upload failed');
    } finally {
      setProgress(null);
    }
  }

  return (
    <form onSubmit={submit} className="form" aria-label="Upload a video">
      <label>
        Title
        <input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={200} disabled={busy} />
      </label>
      <label>
        Description
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={5000}
          disabled={busy}
        />
      </label>
      <label>
        Tags (comma separated)
        <input value={tags} onChange={(e) => setTags(e.target.value)} disabled={busy} />
      </label>
      <label>
        Visibility
        <select value={visibility} onChange={(e) => setVisibility(e.target.value as Visibility)} disabled={busy}>
          <option value="private">Private</option>
          <option value="unlisted">Unlisted</option>
          <option value="public">Public</option>
        </select>
      </label>
      <label>
        Video file
        <input type="file" accept="video/*" onChange={(e) => setFile(e.target.files?.[0] ?? null)} disabled={busy} />
      </label>
      {busy && (
        <progress value={progress} max={1} aria-label="Upload progress">
          {Math.round(progress * 100)}%
        </progress>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <button type="submit" disabled={busy}>
        Upload
      </button>
    </form>
  );
}
