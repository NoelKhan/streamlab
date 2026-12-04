import { describe, expect, it } from 'vitest';
import { formatDuration } from './format';

describe('formatDuration', () => {
  it('formats mm:ss', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(65.4)).toBe('1:05');
    expect(formatDuration(754)).toBe('12:34');
  });
  it('adds hours past one hour', () => {
    expect(formatDuration(3725)).toBe('1:02:05');
  });
});
