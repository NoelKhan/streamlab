import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/lib/api', () => ({ api: { POST: post } }));
vi.mock('./Player', () => ({ Player: ({ src }: { src: string }) => <div data-testid="player">{src}</div> }));

import { LivePlayer } from './LivePlayer';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('LivePlayer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    post.mockReset();
    post.mockResolvedValue({ data: { viewers: 3 } });
  });
  afterEach(() => vi.useRealTimers());

  it('shows the LIVE badge and sends a uuid heartbeat now and every 10 s', async () => {
    render(<LivePlayer channelId="c1" src="http://m/index.m3u8" viewers={1} />);
    await act(async () => {});
    expect(screen.getByText('LIVE')).toBeInTheDocument();
    expect(screen.getByText('3 viewers')).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
    const viewerId = post.mock.calls[0]?.[1].body.viewer_id as string;
    expect(viewerId).toMatch(UUID);
    expect(localStorage.getItem('streamlab.viewer_id')).toBe(viewerId);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]?.[1].body.viewer_id).toBe(viewerId);
  });

  it('shows an offline notice and no LIVE badge without a source', async () => {
    render(<LivePlayer channelId="c1" src={null} viewers={0} />);
    await act(async () => {});
    expect(screen.queryByText('LIVE')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('offline');
  });
});
