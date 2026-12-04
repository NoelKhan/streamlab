import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { VideoCard } from './VideoCard';

const base = {
  id: '3b241101-e2bb-4255-8caf-4136c566a962',
  title: 'Conference keynote',
  tags: ['talk'],
  duration_s: 754,
  poster: 'http://localhost:9000/streamlab-media/videos/x/poster.jpg',
  created_at: '2026-12-01T10:00:00.000Z',
  published_at: '2026-12-01T10:05:00.000Z',
};

describe('VideoCard', () => {
  it('shows title, duration mm:ss and a processing badge', () => {
    render(<VideoCard video={{ ...base, status: 'processing' }} />);
    expect(screen.getByText('Conference keynote')).toBeInTheDocument();
    expect(screen.getByText('12:34')).toBeInTheDocument();
    expect(screen.getByText('Processing')).toBeInTheDocument();
  });

  it('shows no badge for a ready video and links to the watch page', () => {
    render(<VideoCard video={{ ...base, status: 'ready' }} />);
    expect(screen.queryByText('Processing')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Conference keynote/ })).toHaveAttribute('href', `/watch/${base.id}`);
  });

  it('handles a missing duration and poster', () => {
    render(<VideoCard video={{ ...base, duration_s: null, poster: null }} />);
    expect(screen.getByText('Conference keynote')).toBeInTheDocument();
    expect(screen.queryByText(/^\d+:\d\d$/)).not.toBeInTheDocument();
  });
});
