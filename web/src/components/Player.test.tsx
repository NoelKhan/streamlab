import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state = { supported: true, instances: [] as unknown[] };
  class MockHls {
    static Events = { MANIFEST_PARSED: 'hlsManifestParsed', ERROR: 'hlsError' };
    static isSupported = () => state.supported;
    handlers: Record<string, (...args: unknown[]) => void> = {};
    levels = [{ height: 360 }, { height: 720 }];
    currentLevel = -1;
    loadSource = vi.fn();
    attachMedia = vi.fn();
    destroy = vi.fn();
    constructor() {
      state.instances.push(this);
    }
    on(event: string, fn: (...args: unknown[]) => void) {
      this.handlers[event] = fn;
    }
    emit(event: string) {
      this.handlers[event]?.(event, {});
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
});
