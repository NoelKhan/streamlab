import { afterEach, describe, expect, it, vi } from 'vitest';
import { getViewerId } from './viewer';

describe('getViewerId', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps one uuid in localStorage', () => {
    localStorage.clear();
    const id = getViewerId();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(getViewerId()).toBe(id);
  });

  it('falls back to memory when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const id = getViewerId();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(getViewerId()).toBe(id);
  });
});
