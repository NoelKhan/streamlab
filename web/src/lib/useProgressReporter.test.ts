import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { put } = vi.hoisted(() => ({ put: vi.fn() }));
vi.mock('./api', () => ({ api: { PUT: put } }));

import { useProgressReporter } from './useProgressReporter';

describe('useProgressReporter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    put.mockReset();
    put.mockResolvedValue({});
  });
  afterEach(() => vi.useRealTimers());

  it('saves the latest position every 10 s and skips unchanged positions', () => {
    const { result } = renderHook(() => useProgressReporter('v1', true));
    result.current(12.5, 'tick');
    expect(put).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]?.[0]).toBe('/api/videos/{id}/progress');
    expect(put.mock.calls[0]?.[1]).toMatchObject({ params: { path: { id: 'v1' } }, body: { position_s: 12.5 } });
    vi.advanceTimersByTime(10_000);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('saves immediately on pause and with keepalive when the page is hidden', () => {
    const { result } = renderHook(() => useProgressReporter('v1', true));
    result.current(30, 'pause');
    expect(put).toHaveBeenCalledTimes(1);
    result.current(31, 'tick');
    window.dispatchEvent(new Event('pagehide'));
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[1]?.[1]).toMatchObject({ keepalive: true, body: { position_s: 31 } });
  });

  it('does nothing when signed out', () => {
    const { result } = renderHook(() => useProgressReporter('v1', false));
    result.current(5, 'pause');
    vi.advanceTimersByTime(20_000);
    expect(put).not.toHaveBeenCalled();
  });

  it('retries a failed save on the next tick', async () => {
    put.mockResolvedValueOnce({ error: { error: { code: 'internal', message: 'x' } } });
    const { result } = renderHook(() => useProgressReporter('v1', true));
    result.current(12, 'tick');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(put).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(put).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(put).toHaveBeenCalledTimes(2);
  });
});
