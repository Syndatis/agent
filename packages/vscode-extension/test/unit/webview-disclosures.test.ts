// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { openDisclosures, restoreDisclosures, toggleDisclosure } from '../../src/webview/session/disclosures';

/**
 * The reasoning of a streaming reply used to snap shut on every token: the
 * entry's markup is replaced on each delta, and the open state lived only in
 * that markup. It now rides a stable key across the replacement.
 */
function entry(html: string): HTMLElement {
  const node = document.createElement('div');
  node.innerHTML = html;
  return node;
}

const turn = (reasoning: string) =>
  `<div class="disclosure" data-disc="thinking:0">Reasoning</div><div class="thinking" hidden>${reasoning}</div>` +
  `<div class="tools"><div class="tool"><div class="disclosure" data-disc="result:call_1">Result</div><pre hidden>ok</pre></div></div>`;

describe('disclosures across a re-render', () => {
  it('keeps an opened Reasoning open when the streaming entry is re-rendered', () => {
    const node = entry(turn('thinking…'));
    const reasoning = node.querySelector<HTMLElement>('[data-disc="thinking:0"]')!;
    expect(toggleDisclosure(reasoning)).toBe(true);
    expect(node.querySelector('.thinking')!.hasAttribute('hidden')).toBe(false);

    // Next token arrives: the renderer replaces the markup.
    const open = openDisclosures(node);
    node.innerHTML = turn('thinking… more');
    restoreDisclosures(node, open);

    const again = node.querySelector<HTMLElement>('[data-disc="thinking:0"]')!;
    expect(again.classList.contains('open')).toBe(true);
    expect(node.querySelector('.thinking')!.hasAttribute('hidden')).toBe(false);
    // The tool result the user never opened stays closed.
    expect(node.querySelector('pre')!.hasAttribute('hidden')).toBe(true);
  });

  it('tool results are keyed by call id, so they survive too', () => {
    const node = entry(turn('t'));
    toggleDisclosure(node.querySelector<HTMLElement>('[data-disc="result:call_1"]')!);
    const open = openDisclosures(node);
    expect([...open]).toEqual(['result:call_1']);
    node.innerHTML = turn('t2');
    restoreDisclosures(node, open);
    expect(node.querySelector('pre')!.hasAttribute('hidden')).toBe(false);
  });

  it('toggling twice closes again', () => {
    const node = entry(turn('t'));
    const el = node.querySelector<HTMLElement>('[data-disc="thinking:0"]')!;
    toggleDisclosure(el);
    expect(toggleDisclosure(el)).toBe(false);
    expect(node.querySelector('.thinking')!.hasAttribute('hidden')).toBe(true);
    expect(openDisclosures(node).size).toBe(0);
  });
});
