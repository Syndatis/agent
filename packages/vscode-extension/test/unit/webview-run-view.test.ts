// @vitest-environment jsdom
import { initialState, type Entry, type ViewState } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import { runBodyHtml } from '../../src/webview/session/run-view';

function run(entries: Entry[], labels: Record<string, string> = {}, visible: string[] = []): ViewState {
  const state = initialState();
  state.entries = entries;
  state.groupLabels = labels;
  // A box is visible once its state looped, or it is not a step wrapper at all.
  for (const key of visible) state.stepInfo[key] = { key, state: key, iterations: 2 };
  return state;
}

const narration = (id: string, content: string, path?: string[]): Entry => ({ kind: 'narration', id, ts: '', content, ...(path ? { path } : {}) }) as Entry;

describe('runBodyHtml', () => {
  it('draws a run’s entries in order, nested under one closed disclosure per box', () => {
    const root = document.createElement('div');
    root.innerHTML = runBodyHtml(
      run([narration('1', 'first'), narration('2', 'inside', ['review']), narration('3', 'last')], { review: 'Review' }),
      'r1',
      (e) => `<span>${(e as { content: string }).content}</span>`,
    );
    expect([...root.querySelectorAll('.entry span')].map((s) => s.textContent)).toEqual(['first', 'inside', 'last']);
    const box = root.querySelector('.run-group') as HTMLElement;
    expect(box.dataset.disc).toBe('run:r1:review');
    expect(box.textContent).toContain('Review');
    expect((box.nextElementSibling as HTMLElement).hasAttribute('hidden')).toBe(true);
  });

  it('says so when the run has no steps', () => {
    expect(runBodyHtml(run([]), 'r1', () => '')).toContain('no steps');
  });
});
