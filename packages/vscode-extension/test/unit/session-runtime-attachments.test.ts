import { describe, expect, it, vi } from 'vitest';

import { SessionRuntime } from '../../src/panels/session-runtime';

import { fakeLink } from './fake-link';

/**
 * The composer can send images and audio. The webview posts
 * `{type:'send', content, attachments}` with `attachments` in the wire shape
 * `{data, mimeType, name?}`; the host forwards them to the server. An
 * attachment-only message (empty text) is legal, and an empty message with no
 * attachments is still dropped.
 */
function harness() {
  const client = {
    getSession: vi.fn().mockResolvedValue({ id: 's1', type: 'chat', status: 'idle', title: 'T' }),
    subscribeSession: vi.fn(() => ({ close: vi.fn(), onEvent: vi.fn() })),
    sendMessage: vi.fn().mockResolvedValue(undefined),
  };
  const link = fakeLink(client) as any;
  const posted: any[] = [];
  let receive: ((msg: unknown) => void) | undefined;
  const webview = {
    options: {},
    html: '',
    cspSource: 'vscode-resource:',
    asWebviewUri: (u: unknown) => u,
    postMessage: vi.fn((m: unknown) => {
      posted.push(m);
      return Promise.resolve(true);
    }),
    onDidReceiveMessage: vi.fn((cb: (msg: unknown) => void) => {
      receive = cb;
      return { dispose: vi.fn() };
    }),
  } as any;
  const runtime = new SessionRuntime(link, { path: '/ext' } as any, 's1');
  runtime.bind(webview);
  return { client, posted, send: (msg: unknown) => receive?.(msg) };
}

describe('SessionRuntime send with attachments', () => {
  it('forwards attachments to the client alongside the content', async () => {
    const h = harness();
    const attachments = [
      { data: 'aGVsbG8=', mimeType: 'image/png', name: 'pic.png' },
      { data: 'd29ybGQ=', mimeType: 'audio/wav', name: 'clip.wav' },
    ];
    h.send({ type: 'send', content: 'look at this', attachments });
    await vi.waitFor(() => expect(h.client.sendMessage).toHaveBeenCalledTimes(1));
    expect(h.client.sendMessage).toHaveBeenCalledWith('s1', 'look at this', attachments);
  });

  it('sends an attachment-only message with empty content', async () => {
    const h = harness();
    const attachments = [{ data: 'aGVsbG8=', mimeType: 'image/png', name: 'pic.png' }];
    h.send({ type: 'send', content: '', attachments });
    await vi.waitFor(() => expect(h.client.sendMessage).toHaveBeenCalledTimes(1));
    expect(h.client.sendMessage).toHaveBeenCalledWith('s1', '', attachments);
  });

  it('still drops an empty message with no attachments', async () => {
    const h = harness();
    h.send({ type: 'send', content: '   ' });
    await Promise.resolve();
    expect(h.client.sendMessage).not.toHaveBeenCalled();
  });

  it('filters malformed attachment entries rather than sending them on', async () => {
    const h = harness();
    h.send({
      type: 'send',
      content: 'hi',
      attachments: [
        { data: 'aGVsbG8=', mimeType: 'image/png', name: 'ok.png' },
        { mimeType: 'image/png' }, // no data
        null,
        'nonsense',
      ],
    });
    await vi.waitFor(() => expect(h.client.sendMessage).toHaveBeenCalledTimes(1));
    expect(h.client.sendMessage).toHaveBeenCalledWith('s1', 'hi', [
      { data: 'aGVsbG8=', mimeType: 'image/png', name: 'ok.png' },
    ]);
  });

  it('passes an empty array through for a plain text message', async () => {
    const h = harness();
    h.send({ type: 'send', content: 'just text' });
    await vi.waitFor(() => expect(h.client.sendMessage).toHaveBeenCalledTimes(1));
    expect(h.client.sendMessage).toHaveBeenCalledWith('s1', 'just text', []);
  });
});
