/** Who a message came from, as a person reading it sees it. */
import { describe, expect, it } from 'vitest';

import { senderLabel } from '../../src/index.js';

describe('the sender label', () => {
  it('labels a session sender with its id and never calls it the user', () => {
    const label = senderLabel('session', 'sess-abc');
    expect(label).toContain('sess-abc');
    expect(label).not.toMatch(/you/i);
  });

  it('names a reflection chat, and says nothing for a message the user wrote', () => {
    expect(senderLabel('reflection')).toMatch(/reflection/i);
    expect(senderLabel(undefined)).toBeUndefined();
    expect(senderLabel('user')).toBeUndefined();
  });

  it('still says something for a session origin that names no sender', () => {
    expect(senderLabel('session')).toMatch(/another session/i);
  });
});
