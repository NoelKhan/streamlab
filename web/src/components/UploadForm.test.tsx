import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/lib/api', () => ({ api: { POST: post } }));

import { MAX_UPLOAD_BYTES, UploadForm } from './UploadForm';

function fileOfSize(size: number, name = 'clip.mp4') {
  const file = new File(['x'], name, { type: 'video/mp4' });
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

describe('UploadForm', () => {
  beforeEach(() => post.mockReset());

  it('rejects files over 2 GB before requesting a URL', async () => {
    const user = userEvent.setup();
    render(<UploadForm />);
    await user.type(screen.getByLabelText('Title'), 'Big one');
    await user.upload(screen.getByLabelText('Video file'), fileOfSize(MAX_UPLOAD_BYTES + 1));
    await user.click(screen.getByRole('button', { name: 'Upload' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/2 GB/);
    expect(post).not.toHaveBeenCalled();
  });

  it('creates the draft, PUTs to the presigned url and completes the upload', async () => {
    const user = userEvent.setup();
    const onUploaded = vi.fn();
    const putFile = vi.fn().mockResolvedValue(undefined);
    post.mockImplementation(async (path: string) => {
      if (path === '/api/videos') {
        return {
          data: {
            video: { id: 'v1' },
            upload: { url: 'http://s3/put', method: 'PUT', headers: { 'content-type': 'video/mp4' } },
          },
        };
      }
      return { response: { status: 202 } };
    });
    render(<UploadForm onUploaded={onUploaded} putFile={putFile} />);
    await user.type(screen.getByLabelText('Title'), 'Small');
    await user.upload(screen.getByLabelText('Video file'), fileOfSize(1234));
    await user.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith('v1'));
    expect(post.mock.calls[0]?.[0]).toBe('/api/videos');
    expect(post.mock.calls[0]?.[1].body).toMatchObject({ title: 'Small', size_bytes: 1234 });
    expect(putFile).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'http://s3/put', headers: { 'content-type': 'video/mp4' } }),
      expect.any(File),
      expect.any(Function)
    );
    expect(post.mock.calls[1]?.[0]).toBe('/api/videos/{id}/upload-complete');
  });
});
