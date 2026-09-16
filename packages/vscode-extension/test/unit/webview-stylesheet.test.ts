// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * A rule inserted between two lines of a selector list once became
 * `html, [hidden] { display: none !important }` and blanked every session
 * view: the document root was hidden, and nothing checked the root.
 */
describe('session stylesheet', () => {
  const css = readFileSync(join(__dirname, '../../src/webview/style.css'), 'utf8');

  it('never hides the document root, the body, or the shell', () => {
    document.head.innerHTML = `<style>${css}</style>`;
    document.body.className = 'session surface-view';
    document.body.innerHTML = '<div id="root"><header class="session-header"></header><div class="workspace"><main class="transcript"></main></div></div>';
    for (const el of [document.documentElement, document.body, ...document.querySelectorAll<HTMLElement>('#root, .session-header, .workspace, .transcript')]) {
      expect(getComputedStyle(el).display, el.tagName + '.' + el.className).not.toBe('none');
    }
  });

  it('lets the hidden attribute win over a class with its own display', () => {
    document.head.innerHTML = `<style>${css}</style>`;
    document.body.innerHTML = '<aside class="outline" hidden></aside><aside class="outline"></aside>';
    const [hidden, shown] = document.querySelectorAll<HTMLElement>('.outline');
    expect(getComputedStyle(hidden).display).toBe('none');
    expect(getComputedStyle(shown).display).toBe('flex');
  });
});
