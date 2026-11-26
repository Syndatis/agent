/** Relative times read a server's zone-less SQLite timestamps as UTC, as it writes them. */
import { describe, expect, it } from 'vitest';

import { relativeTime, serverDate, serverTimeMs } from '../../src/index.js';

describe('relativeTime', () => {
  const now = Date.parse('2026-09-21T12:00:00Z');
  it('reads SQLite timestamps as UTC and ISO ones as given', () => {
    expect(relativeTime('2026-09-21 11:35:00.123', now)).toBe('25 min ago');
    expect(relativeTime('2026-09-21T11:35:00Z', now)).toBe('25 min ago');
    expect(relativeTime('not a time', now)).toBe('');
    expect(relativeTime('2026-09-21T12:30:00Z', now)).toBe('just now');
    expect(relativeTime('2026-09-18T12:00:00Z', now)).toBe('3 days ago');
  });

  it('reads an unreadable or missing time as zero, or an Invalid Date', () => {
    expect(serverTimeMs(undefined)).toBe(0);
    expect(serverTimeMs('2026-09-21 11:35')).toBe(Date.parse('2026-09-21T11:35:00Z'));
    expect(Number.isNaN(serverDate('soon').getTime())).toBe(true);
  });
});
