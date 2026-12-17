// @vitest-environment jsdom
/**
 * Reflection chats in the editor: every session but a reflection offers
 * Reflect (in its Actions menu and header), a session with reflections offers
 * them first, a reflection chat links the session it reflects on, and the
 * host opens only a session id from that link.
 */
import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

import type { SessionSnapshot } from '../../src/api/types';
import { reflectionPicks, sessionActionItems } from '../../src/commands/session-actions';
import { SessionRuntime } from '../../src/panels/session-runtime';
import { followupTargetOf, reflectionTargetOf, sessionCapabilities, sessionFacts } from '../../src/session-capabilities';
import { followupBannerHtml, reflectionBannerHtml, reflectionsLabel } from '../../src/webview/session/reflection';

import { fakeLink } from './fake-link';

function snap(overrides: Partial<SessionSnapshot> = {}, metadata: Record<string, unknown> = {}): SessionSnapshot {
  return { id: 's1', type: 'chat', status: 'idle', createdAt: '', updatedAt: '', title: 'Chat', metadata, ...overrides };
}

describe('Reflect in the Actions menu', () => {
  it('is offered on chats and workflow runs, not on a reflection chat', () => {
    const commands = (s: SessionSnapshot) => sessionActionItems(sessionFacts(s)).map((i) => i.command);
    expect(commands(snap())).toContain('syndatis.session.reflect');
    expect(commands(snap({ type: 'workflow', status: 'running' }))).toContain('syndatis.session.reflect');
    const mirror = snap({}, { reflectionOf: { id: 'target', title: 'Parser refactor' } });
    expect(sessionFacts(mirror).reflectionOf).toEqual({ id: 'target', title: 'Parser refactor' });
    expect(sessionCapabilities(sessionFacts(mirror)).reflect).toBe(false);
    expect(commands(mirror)).not.toContain('syndatis.session.reflect');
    expect(commands(snap())).toContain('syndatis.session.followup');
    expect(commands(snap({ type: 'workflow', status: 'running' }))).not.toContain('syndatis.session.followup');
    expect(commands(mirror)).not.toContain('syndatis.session.followup');
  });

  it('offers a new reflection first, then the latest five to open', () => {
    const list = Array.from({ length: 7 }, (_, i) => ({ id: `r${i}`, title: `Reflection ${i}`, status: 'idle', updatedAt: '', createdAt: '' }));
    const picks = reflectionPicks(list);
    expect(picks[0]).toMatchObject({ label: '$(add) New Reflection' });
    expect(picks[0].id).toBeUndefined();
    expect(picks.slice(1).map((p) => p.id)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4']);
    expect(picks[1].label).toBe('$(mirror) Open Reflection 0');
  });
});

describe('the reflection banner', () => {
  it('names the session reflected on as a link the host opens', () => {
    const target = reflectionTargetOf({ reflectionOf: { id: 'target', title: 'Parser <refactor>' } })!;
    const div = document.createElement('div');
    div.innerHTML = reflectionBannerHtml(target);
    expect(div.textContent).toBe('Reflection onParser <refactor>');
    expect(div.querySelector('[data-open-session]')?.getAttribute('data-open-session')).toBe('target');
    expect(reflectionTargetOf({})).toBeUndefined();
  });

  it('counts reflections beside Reflect once there are some', () => {
    expect(reflectionsLabel(0)).toBeUndefined();
    expect(reflectionsLabel(3)).toBe('Reflections (3)');
  });

  it('renders a followup banner linking the previous session and its connection', () => {
    const target = followupTargetOf({ followupOf: { id: 'prev', title: 'Parser <v1>', connectionName: 'OpenAI', model: 'gpt-5' } })!;
    const div = document.createElement('div');
    div.innerHTML = followupBannerHtml(target);
    expect(div.textContent).toBe('Followup toParser <v1>(OpenAI · gpt-5)');
    expect(div.querySelector('[data-open-session]')?.getAttribute('data-open-session')).toBe('prev');
    expect(followupTargetOf({})).toBeUndefined();
  });
});

describe('the runtime', () => {
  function harness(listReflections = vi.fn().mockResolvedValue([{ id: 'r1', title: 'Reflection: T', status: 'idle', updatedAt: '', createdAt: '' }])) {
    const client = {
      getSession: vi.fn().mockResolvedValue({ id: 's1', type: 'chat', status: 'idle', title: 'T' }),
      subscribeSession: vi.fn(() => ({ close: vi.fn() })),
      getTodoSnapshot: vi.fn().mockRejectedValue(new Error('no todo')),
      subscribeTodoLists: vi.fn(() => ({ close: vi.fn() })),
      listReflections,
    };
    const posted: any[] = [];
    let receive: ((msg: unknown) => Promise<void> | void) | undefined;
    const webview = {
      options: {}, html: '', cspSource: 'vscode-resource:', asWebviewUri: (u: unknown) => u,
      postMessage: vi.fn((m: unknown) => { posted.push(m); return Promise.resolve(true); }),
      onDidReceiveMessage: vi.fn((cb: (msg: unknown) => void) => { receive = cb; return { dispose: vi.fn() }; }),
    } as any;
    const runtime = new SessionRuntime(fakeLink(client) as any, { path: '/ext' } as any, 's1');
    runtime.bind(webview);
    const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
    return { runtime, client, posted, settle, send: async (m: unknown) => { await receive?.(m); await settle(); } };
  }

  it('hands the session’s reflections to the webview, with the seed too', async () => {
    const h = harness();
    await h.settle();
    expect(h.client.listReflections).toHaveBeenCalledWith('s1');
    expect(h.posted).toContainEqual({ type: 'reflections', reflections: [expect.objectContaining({ id: 'r1' })] });
    h.posted.length = 0;
    await h.send({ type: 'ready' });
    expect(h.posted[0]).toMatchObject({ type: 'seed', reflections: [{ id: 'r1' }] });
    h.runtime.dispose();
  });

  it('opens the session a reflection links, and nothing that is not a session id', async () => {
    const execute = vi.fn().mockResolvedValue(undefined);
    (vscode.commands as any).executeCommand = execute;
    const h = harness();
    await h.settle();
    await h.send({ type: 'open-session', id: 'sess_17_ab' });
    await h.send({ type: 'open-session', id: '../../etc' });
    await h.send({ type: 'command', command: 'syndatis.session.reflect' });
    expect(execute.mock.calls).toEqual([
      ['syndatis.openSessionInEditor', 'sess_17_ab'],
      ['syndatis.session.reflect', 's1', { goal: undefined }],
    ]);
    h.runtime.dispose();
  });
});
