/**
 * @vitest-environment jsdom
 *
 * The info button in a session's header: what it shows, and that it reads the
 * facts when opened and again when the session's status changes.
 */
import type { SessionInfo } from '@syndatis-agent/session-view';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'; // eslint-disable-line import-x/order -- deferred imports below follow vi.mock()

const infoSpy = vi.fn<(id: string) => Promise<SessionInfo>>();
vi.mock('../../src/lib/api', () => ({ getSessionInfo: (id: string) => infoSpy(id) }));

/* eslint-disable import-x/order -- deferred until after vi.mock so the component picks up the mocked api. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

import SessionInfoButton, { connectionLabel, turnsLabel } from '../../src/components/SessionInfo';
import { jobTime } from '../../src/lib/job-format';
/* eslint-enable import-x/order */

const INFO: SessionInfo = {
  id: 's-1', type: 'chat', startedAt: '2026-11-08T09:00:00.000Z', turns: 12, turnUnit: 'message',
  connection: { id: 'c-1', name: 'Team model' }, model: 'big-model', effort: 'high',
  project: { id: 'acme', name: 'Acme' }, task: { id: 'acme:checkout', name: 'Checkout' },
};
const open = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Session info' })); });
/** The panel's rows, as label to value. */
const rows = () => Object.fromEntries([...screen.getByRole('dialog').querySelectorAll('dt')].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]));

beforeEach(() => { infoSpy.mockReset().mockResolvedValue(INFO); });
afterEach(cleanup);

describe('SessionInfoButton', () => {
  it('shows when the session started, its turns, connection, project and task', async () => {
    render(<SessionInfoButton sessionId="s-1" />);
    expect(infoSpy).not.toHaveBeenCalled();
    await open();
    expect(infoSpy).toHaveBeenCalledWith('s-1');
    expect(rows()).toEqual({
      Started: jobTime(INFO.startedAt), Turns: '12', Connection: 'Team model', Model: 'big-model · high', Project: 'Acme', Task: 'Checkout',
    });
  });

  it('reads the facts again when a turn starts or ends while it is open', async () => {
    const view = render(<SessionInfoButton sessionId="s-1" refreshKey="running" />);
    await open();
    infoSpy.mockResolvedValue({ ...INFO, turns: 13 });
    await act(async () => { view.rerender(<SessionInfoButton sessionId="s-1" refreshKey="idle" />); });
    expect(rows().Turns).toBe('13');
  });

  it('closes on Escape, on a click elsewhere, and when another session is opened', async () => {
    const view = render(<SessionInfoButton sessionId="s-1" />);
    await open();
    fireEvent.mouseDown(screen.getByRole('dialog'));
    expect(screen.queryByRole('dialog')).not.toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await open();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('dialog')).toBeNull();
    await open();
    await act(async () => { view.rerender(<SessionInfoButton sessionId="s-2" />); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says why when the facts cannot be read', async () => {
    infoSpy.mockRejectedValue(new Error('server is away'));
    render(<SessionInfoButton sessionId="s-1" />);
    await open();
    expect(screen.getByRole('alert').textContent).toContain('server is away');
  });
});

describe('the labels', () => {
  it('names what a workflow run counts as a turn', () => {
    expect(turnsLabel({ turns: 1, turnUnit: 'model-call' })).toBe('1 model call');
    expect(turnsLabel({ turns: 84, turnUnit: 'model-call' })).toBe('84 model calls');
  });

  it('shows a deleted connection by its id, and an agent that has none', () => {
    expect(connectionLabel({ connection: { id: 'gone' } })).toBe('gone (deleted)');
    expect(connectionLabel({ agent: 'claude-code' })).toBe('Claude Code, no saved connection');
    expect(connectionLabel({})).toBe('Not recorded');
  });
});
