import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({
  api: { GET: get },
  errorMessage: (_e: unknown, fallback = 'Something went wrong') => fallback,
}));

import HomePage from './page';

describe('HomePage', () => {
  beforeEach(() => {
    get.mockReset();
    get.mockImplementation(async (path: string) => {
      if (path === '/api/live') {
        return { data: [{ id: 'c1', name: 'Main stage', live_since: '2026-12-01T00:00:00Z', viewers: 4 }] };
      }
      if (path === '/api/videos') return { data: { items: [], next_cursor: null } };
      throw new Error(`unexpected ${path}`);
    });
  });

  it('shows the public live strip from /api/live and never calls /api/me/channels', async () => {
    render(<HomePage />);
    const link = await screen.findByRole('link', { name: /Main stage/ });
    expect(link).toHaveAttribute('href', '/live/c1');
    expect(link).toHaveTextContent('4 watching');
    expect(get.mock.calls.map((c) => c[0])).not.toContain('/api/me/channels');
  });
});
