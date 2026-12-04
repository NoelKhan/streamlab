import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/api', () => ({
  api: { GET: get, POST: post },
  errorMessage: (e: unknown, fallback = 'Something went wrong') =>
    (e as { error?: { message?: string } } | undefined)?.error?.message ?? fallback,
}));

import { ChannelManager } from './ChannelManager';

const channel = (id: string, name: string) => ({
  id,
  owner_id: 'u1',
  name,
  recording_visibility: 'private',
  live: false,
  live_since: null,
  viewers: 0,
  created_at: '2026-12-01T00:00:00.000Z',
});

describe('ChannelManager', () => {
  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    localStorage.clear();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    get.mockResolvedValue({ data: [channel('c1', 'Main stage')] });
  });

  it('shows the stream key once after create, in state only', async () => {
    const user = userEvent.setup();
    post.mockResolvedValue({
      data: {
        channel: channel('c2', 'Side'),
        stream_key: 'secret-key-1',
        ingest: { server: 'rtmp://localhost:1935/live', key: 'c2?key=secret-key-1' },
      },
    });
    render(<ChannelManager />);
    expect(await screen.findByText('Main stage')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Channel name'), 'Side');
    await user.click(screen.getByRole('button', { name: 'Create channel' }));
    expect(await screen.findByText('rtmp://localhost:1935/live')).toBeInTheDocument();
    expect(screen.getByText('c2?key=secret-key-1')).toBeInTheDocument();
    expect(JSON.stringify({ ...localStorage })).not.toContain('secret-key-1');
    await user.click(screen.getByRole('button', { name: 'I have saved it' }));
    expect(screen.queryByText('c2?key=secret-key-1')).not.toBeInTheDocument();
  });

  it('rotating a key replaces the previously shown key', async () => {
    const user = userEvent.setup();
    post.mockResolvedValue({
      data: { stream_key: 'rotated', ingest: { server: 'rtmp://localhost:1935/live', key: 'c1?key=rotated' } },
    });
    render(<ChannelManager />);
    await user.click(await screen.findByRole('button', { name: 'Rotate key for Main stage' }));
    await waitFor(() => expect(screen.getByText('c1?key=rotated')).toBeInTheDocument());
    expect(post.mock.calls[0]?.[0]).toBe('/api/channels/{id}/rotate-key');
  });

  it('does not rotate when the confirmation is declined', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<ChannelManager />);
    await user.click(await screen.findByRole('button', { name: 'Rotate key for Main stage' }));
    expect(post).not.toHaveBeenCalled();
  });
});
