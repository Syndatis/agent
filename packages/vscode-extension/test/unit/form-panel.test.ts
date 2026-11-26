/**
 * A form whose link went down answers Save, Test and Fetch with why nothing
 * happened; the webview has already shown "Saving…" and would wait for ever.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

import { FormPanel } from '../../src/panels/form-panel';

import { fakeLink } from './fake-link';

afterEach(() => {
  FormPanel.disposeAll();
  vi.restoreAllMocks();
});

async function openForm() {
  const posted: Array<{ type: string; [k: string]: unknown }> = [];
  let receive: ((msg: unknown) => Promise<void> | void) | undefined;
  let closed: (() => void) | undefined;
  const panel = {
    webview: {
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: (u: unknown) => u,
      postMessage: vi.fn((m: { type: string }) => { posted.push(m); return Promise.resolve(true); }),
      onDidReceiveMessage: vi.fn((cb: (msg: unknown) => void) => { receive = cb; return { dispose: vi.fn() }; }),
    },
    onDidDispose: vi.fn((cb: () => void) => { closed = cb; return { dispose: vi.fn() }; }),
    reveal: vi.fn(),
    dispose: vi.fn(() => closed?.()),
  };
  vi.spyOn(vscode.window, 'createWebviewPanel').mockReturnValue(panel as never);
  const link = fakeLink({});
  await FormPanel.show({ link: link as never, extensionUri: { fsPath: '/ext' } as never, kind: 'persona', onSaved: () => undefined });
  link.change('error');
  return { posted, send: (msg: unknown) => receive!(msg) };
}

describe('FormPanel with the link down', () => {
  it('fails a save instead of dropping it', async () => {
    const form = await openForm();
    await form.send({ type: 'save', value: { id: 'p', name: 'P' } });
    expect(form.posted).toEqual([{ type: 'saveFailed', message: 'Could not save: not connected to the server (error).' }]);
  });

  it('answers a test and a model listing', async () => {
    const form = await openForm();
    await form.send({ type: 'test', value: {} });
    await form.send({ type: 'fetchModels', provider: 'openai' });
    expect(form.posted.map((m) => m.type)).toEqual(['testResult', 'models']);
    expect(form.posted[0]).toMatchObject({ ok: false });
  });
});
