import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state = { supported: true, instances: [] as unknown[] };
  class MockHls {
    static Events = { MANIFEST_PARSED: 'hlsManifestParsed', ERROR: 'hlsError' };
    static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' };
    static ErrorDetails = { MANIFEST_LOAD_ERROR: 'manifestLoadError', MANIFEST_LOAD_TIMEOUT: 'manifestLoadTimeOut' };
    static isSupported = () => state.supported;
    handlers: Record<string, (...args: unknown[]) => void> = {};
    levels = [{ height: 360 }, { height: 720 }];
    currentLevel = -1;
    loadSource = vi.fn();
    attachMedia = vi.fn();
    destroy = vi.fn();
    startLoad = vi.fn();
    recoverMediaError = vi.fn();
    constructor() {
      state.instances.push(this);
    }
    on(event: string, fn: (...args: unknown[]) => void) {
      this.handlers[event] = fn;
    }
    emit(event: string, data: unknown = {}) {
      this.handlers[event]?.(event, data);
    }
  }
  return { state, MockHls };
});
vi.mock('hls.js', () => ({ default: h.MockHls }));

import { Player } from './Player';

type Instance = InstanceType<typeof h.MockHls>;
const last = () => h.state.instances.at(-1) as Instance;

describe('Player', () => {
  beforeEach(() => {
    h.state.supported = true;
    h.state.instances.length = 0;
  });

  it('seeks to startAt once the manifest is parsed', () => {
    const { container } = render(<Player src="http://x/master.m3u8" startAt={42} />);
    const video = container.querySelector('video') as HTMLVideoElement;
    expect(last().loadSource).toHaveBeenCalledWith('http://x/master.m3u8');
    expect(last().attachMedia).toHaveBeenCalledWith(video);
    expect(video.currentTime).toBe(0);
    act(() => last().emit('hlsManifestParsed'));
    expect(video.currentTime).toBe(42);
  });

  it('lists the quality levels plus Auto and switches level', async () => {
    const user = userEvent.setup();
    render(<Player src="http://x/master.m3u8" />);
    act(() => last().emit('hlsManifestParsed'));
    const select = screen.getByLabelText('Quality');
    expect(Array.from((select as HTMLSelectElement).options).map((o) => o.text)).toEqual(['Auto', '360p', '720p']);
    await user.selectOptions(select, '720p');
    expect(last().currentLevel).toBe(1);
    await user.selectOptions(select, 'Auto');
    expect(last().currentLevel).toBe(-1);
  });

  it('falls back to native HLS when hls.js is unsupported', () => {
    h.state.supported = false;
    const { container } = render(<Player src="http://x/master.m3u8" />);
    const video = container.querySelector('video') as HTMLVideoElement;
    expect(h.state.instances).toHaveLength(0);
    expect(video.getAttribute('src')).toBe('http://x/master.m3u8');
    expect(screen.queryByLabelText('Quality')).not.toBeInTheDocument();
  });

  it('reports progress on timeupdate and on pause, and destroys hls on unmount', () => {
    const onProgress = vi.fn();
    const { container, unmount } = render(<Player src="http://x/master.m3u8" onProgress={onProgress} />);
    const video = container.querySelector('video') as HTMLVideoElement;
    video.currentTime = 7;
    fireEvent.timeUpdate(video);
    expect(onProgress).toHaveBeenLastCalledWith(7, 'tick');
    video.currentTime = 9;
    fireEvent.pause(video);
    expect(onProgress).toHaveBeenLastCalledWith(9, 'pause');
    const instance = last();
    unmount();
    expect(instance.destroy).toHaveBeenCalled();
  });

  it('applies a startAt that arrives after the manifest, until playback has started', () => {
    const { container, rerender } = render(<Player src="http://x/master.m3u8" />);
    const video = container.querySelector('video') as HTMLVideoElement;
    act(() => last().emit('hlsManifestParsed'));
    expect(video.currentTime).toBe(0);
    rerender(<Player src="http://x/master.m3u8" startAt={42} />);
    expect(video.currentTime).toBe(42);
  });

  it('ignores a late startAt once the user has started playing', () => {
    const { container, rerender } = render(<Player src="http://x/master.m3u8" />);
    const video = container.querySelector('video') as HTMLVideoElement;
    act(() => last().emit('hlsManifestParsed'));
    fireEvent.play(video);
    rerender(<Player src="http://x/master.m3u8" startAt={42} />);
    expect(video.currentTime).toBe(0);
  });

  describe('fatal errors', () => {
    afterEach(() => vi.useRealTimers());

    it('recovers once from a fatal media error, then shows an error', () => {
      render(<Player src="http://x/master.m3u8" />);
      const fatalMedia = { fatal: true, type: 'mediaError' };
      act(() => last().emit('hlsError', fatalMedia));
      expect(last().recoverMediaError).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      act(() => last().emit('hlsError', fatalMedia));
      expect(last().recoverMediaError).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('alert')).toHaveTextContent(/could not be played/);
    });

    it('restarts loading once after a fatal network error, then shows an error', () => {
      render(<Player src="http://x/master.m3u8" />);
      act(() => last().emit('hlsManifestParsed'));
      const fatalNet = { fatal: true, type: 'networkError' };
      act(() => last().emit('hlsError', fatalNet));
      expect(last().startLoad).toHaveBeenCalledTimes(1);
      act(() => last().emit('hlsError', fatalNet));
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });

    it('ignores non-fatal errors', () => {
      render(<Player src="http://x/master.m3u8" />);
      act(() => last().emit('hlsError', { fatal: false, type: 'networkError' }));
      expect(last().startLoad).not.toHaveBeenCalled();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('keeps retrying a live manifest that is not there yet, then gives up', () => {
      vi.useFakeTimers();
      render(<Player src="http://x/index.m3u8" live />);
      const fatalNet = { fatal: true, type: 'networkError', details: 'manifestLoadError' };
      expect(last().loadSource).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 3; i++) {
        act(() => last().emit('hlsError', fatalNet));
        act(() => void vi.advanceTimersByTime(2000));
      }
      // a failed manifest is requested again with loadSource (startLoad cannot, there are no levels yet)
      expect(last().loadSource).toHaveBeenCalledTimes(4);
      expect(last().loadSource).toHaveBeenLastCalledWith('http://x/index.m3u8');
      expect(last().startLoad).not.toHaveBeenCalled();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      for (let i = 0; i < 20; i++) {
        act(() => last().emit('hlsError', fatalNet));
        act(() => void vi.advanceTimersByTime(2000));
      }
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });

    it('resets the live retry budget after the manifest parses', () => {
      vi.useFakeTimers();
      render(<Player src="http://x/index.m3u8" live />);
      const fatalNet = { fatal: true, type: 'networkError', details: 'manifestLoadError' };
      for (let i = 0; i < 14; i++) {
        act(() => last().emit('hlsError', fatalNet));
        act(() => void vi.advanceTimersByTime(2000));
      }
      act(() => last().emit('hlsManifestParsed'));
      // after parsing, a network error is a segment problem: startLoad, with a fresh budget
      for (let i = 0; i < 14; i++) {
        act(() => last().emit('hlsError', { fatal: true, type: 'networkError' }));
        act(() => void vi.advanceTimersByTime(2000));
      }
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(last().startLoad).toHaveBeenCalledTimes(14);
    });
  });
});
