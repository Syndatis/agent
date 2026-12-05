// @vitest-environment jsdom
/**
 * The composer while a chat works: it stays open, offers the queue/steer
 * switch, and says how the message goes; a workflow's composer locks as it
 * did. The strip lists what waits, and a delivered message is marked.
 */
import type { QueuedMessage } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import { composerFacts, deliveryBadgesHtml, queuedStripHtml, steerToggleTitle } from '../../src/webview/session/composer';

const chat = { sessionType: 'chat' as const, iterative: false, awaitingInput: undefined, sending: false, status: 'idle' as const };

describe('composerFacts', () => {
  it('sends an idle chat’s message as usual, saying queue in case it turned busy unseen', () => {
    expect(composerFacts(chat, 'steer', false)).toMatchObject({
      shown: true, busy: false, steerable: false, locked: false, delivery: 'queue', sendLabel: 'Send', placeholder: 'Send a message…',
    });
  });

  it('keeps a running chat’s composer open, queueing by default and steering when switched', () => {
    const running = { ...chat, status: 'running' as const };
    expect(composerFacts(running, 'queue', false)).toMatchObject({
      busy: true, steerable: true, locked: false, delivery: 'queue', sendLabel: 'Queue', placeholder: 'Queue a message for when this turn ends…',
    });
    expect(composerFacts(running, 'steer', false)).toMatchObject({ delivery: 'steer', sendLabel: 'Steer', placeholder: 'Steer the running turn…' });
    // A message with files is always queued.
    expect(composerFacts(running, 'steer', true)).toMatchObject({ delivery: 'queue', sendLabel: 'Queue' });
    // A send on its way counts as busy too.
    expect(composerFacts({ ...chat, sending: true }, 'queue', false).steerable).toBe(true);
  });

  it('locks an iterative workflow while its iteration runs, and hides a plain workflow’s composer', () => {
    const iterating = { ...chat, sessionType: 'workflow' as const, iterative: true, awaitingInput: { prompt: 'Next?', options: [], executionId: 'x' } };
    expect(composerFacts(iterating, 'queue', false)).toMatchObject({ shown: true, locked: false, delivery: undefined, sendLabel: 'Send', placeholder: 'Describe the next iteration…' });
    expect(composerFacts({ ...iterating, sending: true }, 'steer', false)).toMatchObject({ locked: true, steerable: false, delivery: undefined, sendLabel: 'Sending…' });
    expect(composerFacts({ ...chat, sessionType: 'workflow' }, 'queue', false).shown).toBe(false);
  });

  it('says what the switch does', () => {
    expect(steerToggleTitle('steer', false)).toMatch(/^Steer: .*Switches back to Queue/);
    expect(steerToggleTitle('queue', false)).toMatch(/^Queue: /);
    expect(steerToggleTitle('queue', true)).toMatch(/files is queued/);
  });
});

describe('queuedStripHtml', () => {
  const render = (queued: QueuedMessage[]) => {
    const div = document.createElement('div');
    div.innerHTML = queuedStripHtml(queued);
    return div;
  };

  it('lists each waiting message with how it goes and a cross to take it back', () => {
    const strip = render([
      { id: 'q1', content: 'Also check <the> tests', mode: 'queue', at: '' },
      { id: 'q2', content: 'Use the new API', mode: 'steer', at: '', from: 'reflection', attachments: 2, cancellable: false },
    ]);
    const items = [...strip.querySelectorAll('.queued-item')];
    expect(items.map((i) => i.textContent)).toEqual(['queuedAlso check <the> tests✕', 'steerfrom Reflection chatUse the new API+2 filessent']);
    expect(items[0].querySelector('[data-queued-cancel]')?.getAttribute('data-queued-cancel')).toBe('q1');
    // Claude Code holds what it was given: nothing to take back.
    expect(items[1].querySelector('[data-queued-cancel]')).toBeNull();
  });
});

describe('deliveryBadgesHtml', () => {
  const user = (extra: Record<string, unknown>) => ({ kind: 'user' as const, id: 'u', ts: '', content: 'x', ...extra });

  it('marks a steered, a queued and a reflection’s message, and leaves an ordinary one alone', () => {
    expect(deliveryBadgesHtml(user({ delivery: 'steer', from: 'reflection' }))).toContain('from Reflection chat');
    // A message from another session names it, and is never called the user's.
    const fromSession = deliveryBadgesHtml(user({ delivery: 'queue', from: 'session', fromSessionId: 'sess-abc' }));
    expect(fromSession).toContain('sess-abc');
    expect(fromSession).not.toMatch(/\byou\b/i);
    expect(deliveryBadgesHtml(user({ delivery: 'steer' }))).toContain('steered in');
    expect(deliveryBadgesHtml(user({ delivery: 'queue' }))).toContain('sent from queue');
    expect(deliveryBadgesHtml(user({}))).toBe('');
  });
});
