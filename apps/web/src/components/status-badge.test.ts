import { describe, expect, test } from 'bun:test';

import { formatDuration } from './status-badge';

describe('formatDuration', () => {
  test('returns em dash when job has not started', () => {
    expect(formatDuration(null, null, 1_700_000_000_000)).toBe('—');
  });

  test('formats live elapsed seconds, minutes, and hours using nowMs', () => {
    const start = '2026-12-31T12:00:00.000Z';
    const startMs = Date.parse(start);

    expect(formatDuration(start, null, startMs - 5000)).toBe('0s');
    expect(formatDuration(start, null, startMs + 12_900)).toBe('12s');
    expect(formatDuration(start, null, startMs + 125_000)).toBe('2m 5s');
    expect(formatDuration(start, null, startMs + 3_725_000)).toBe('1h 2m 5s');
  });

  test('freezes elapsed time once finishedAt is present', () => {
    const start = '2026-12-31T12:00:00.000Z';
    const end = '2026-12-31T12:01:30.000Z';

    expect(formatDuration(start, end, Date.parse(end) + 999_000)).toBe('1m 30s');
  });
});
