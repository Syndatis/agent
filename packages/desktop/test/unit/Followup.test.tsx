/**
 * @vitest-environment jsdom
 *
 * Followup chats: picking any active connection (native or coding agent),
 * optionally requesting a handoff note from the previous model, opening
 * existing followups, and rendering the followup banner with its collapsible
 * handoff note.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ConnectionConfig, FollowupSummary } from '../../src/lib/api';

let followups: FollowupSummary[] = [];
let connections: ConnectionConfig[] = [
  { id: 'c-openai', name: 'OpenAI', provider: 'openai', model: 'gpt-5' },
  { id: 'c-codex', name: 'Codex CLI', provider: 'codex', model: 'o3' },
  { id: 'c-tts', name: 'TTS', provider: 'openai-tts' },
  { id: 'c-off', name: 'Disabled', provider: 'anthropic', active: false },
];

const listFollowupsSpy = vi.fn(async (_id: string) => followups);
const followupSpy = vi.fn(async (_id: string, _params?: unknown) => 'f-new');
const getConnectionsSpy = vi.fn(async () => connections);
const getDefaultSpy = vi.fn(async () => 'c-openai');
const getModelsSpy = vi.fn(async () => ({
  defaultModel: 'o3',
  efforts: ['low', 'high'],
  models: [{ id: 'o3', name: 'o3', efforts: ['low', 'high'] }],
}));

vi.mock('../../src/lib/api', () => ({
  listFollowups: (id: string) => listFollowupsSpy(id),
  followupSession: (id: string, params?: unknown) => followupSpy(id, params),
  getConnections: () => getConnectionsSpy(),
  getDefaultConnectionId: () => getDefaultSpy(),
  getExecutorModels: () => getModelsSpy(),
}));

/* eslint-disable import-x/order -- deferred until after vi.mock so the component picks up the mocked api. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

import { FollowupBanner, FollowupControl, followupTargetOf } from '../../src/components/Followup';
/* eslint-enable import-x/order */

const summary = (id: string, title: string): FollowupSummary => ({
  id, title, status: 'idle', updatedAt: '2026-12-17T10:00:00Z', createdAt: '2026-12-17T09:00:00Z',
});

afterEach(() => {
  cleanup();
  followups = [];
  listFollowupsSpy.mockClear();
  followupSpy.mockReset().mockResolvedValue('f-new');
  getConnectionsSpy.mockClear();
  getDefaultSpy.mockClear();
  getModelsSpy.mockClear();
});

async function mountControl(props: Partial<React.ComponentProps<typeof FollowupControl>> = {}) {
  const onOpenSession = props.onOpenSession ?? vi.fn();
  render(<FollowupControl sessionId="prev-1" currentConnectionId="c-openai" onOpenSession={onOpenSession} {...props} />);
  await act(async () => { await Promise.resolve(); });
  return onOpenSession;
}

describe('FollowupControl', () => {
  it('lets the user pick a connection (native or coding agent) and optional handoff note, then opens the new chat', async () => {
    const open = await mountControl();
    expect(listFollowupsSpy).toHaveBeenCalledWith('prev-1');

    await act(async () => { fireEvent.click(screen.getByTestId('followup-button')); });
    await act(async () => { await Promise.resolve(); });

    const select = screen.getByTestId('followup-connection-select') as HTMLSelectElement;
    const optionValues = [...select.options].map((o) => o.value);
    // Speech and inactive connections are excluded; both native and coding-agent connections are offered.
    expect(optionValues).toEqual(['c-openai', 'c-codex']);
    expect(select.value).toBe('c-openai');

    // Switch to Codex CLI and tick the optional handoff note checkbox.
    await act(async () => { fireEvent.change(select, { target: { value: 'c-codex' } }); });
    const checkbox = screen.getByTestId('followup-handoff-checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);

    await act(async () => { fireEvent.click(screen.getByTestId('followup-submit')); });
    expect(followupSpy).toHaveBeenCalledWith('prev-1', { connectionId: 'c-codex', handoffNote: true });
    expect(open).toHaveBeenCalledWith('f-new');
  });

  it('disables the handoff note checkbox while the session is running', async () => {
    await mountControl({ running: true });
    await act(async () => { fireEvent.click(screen.getByTestId('followup-button')); });
    await act(async () => { await Promise.resolve(); });

    const checkbox = screen.getByTestId('followup-handoff-checkbox') as HTMLInputElement;
    expect(checkbox.disabled).toBe(true);
    expect(screen.getByTestId('followup-panel').textContent).toContain('unavailable while this session is running');

    await act(async () => { fireEvent.click(screen.getByTestId('followup-submit')); });
    expect(followupSpy).toHaveBeenCalledWith('prev-1', { connectionId: 'c-openai' });
  });

  it('lists existing followups and reports creation errors clearly', async () => {
    followups = [summary('f1', 'Followup: Parser')];
    followupSpy.mockRejectedValueOnce(new Error('handoff failed'));
    const open = await mountControl();
    expect(screen.getByTestId('followups-button').textContent).toBe('Followups (1)');

    await act(async () => { fireEvent.click(screen.getByTestId('followups-button')); });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('followup-list').textContent).toContain('Followup: Parser');

    await act(async () => { fireEvent.click(screen.getByTestId('followup-submit')); });
    expect(screen.getByRole('alert').textContent).toBe('Could not open followup: handoff failed');
    expect(open).not.toHaveBeenCalled();
  });
});

describe('FollowupBanner and followupTargetOf', () => {
  it('links the previous session, shows previous connection info, and toggles the handoff note', () => {
    const open = vi.fn();
    render(
      <FollowupBanner
        target={{ id: 'prev-1', title: 'Parser refactor', connectionName: 'OpenAI', model: 'gpt-5', handoffNote: '## Done\n\n- Step 1 in `parser.ts`' }}
        onOpenSession={open}
      />,
    );
    expect(screen.getByTestId('followup-banner').textContent).toContain('Followup to');
    expect(screen.getByTestId('followup-banner').textContent).toContain('(OpenAI · gpt-5)');
    const link = screen.getByRole('link', { name: 'Parser refactor' });
    fireEvent.click(link);
    expect(open).toHaveBeenCalledWith('prev-1');

    expect(screen.queryByTestId('followup-handoff-body')).toBeNull();
    fireEvent.click(screen.getByTestId('followup-note-toggle'));
    const note = screen.getByTestId('followup-handoff-body');
    expect(note.querySelector('h2')?.textContent).toBe('Done');
    expect(note.querySelector('li code')?.textContent).toBe('parser.ts');
  });

  it('parses metadata.followupOf safely', () => {
    expect(followupTargetOf({ followupOf: { id: 'p1', title: 'Work', connectionName: 'OpenAI', model: 'gpt-5', handoffNote: 'Note' } }))
      .toEqual({ id: 'p1', title: 'Work', connectionName: 'OpenAI', model: 'gpt-5', handoffNote: 'Note' });
    expect(followupTargetOf({ followupOf: { title: 'no id' } })).toBeUndefined();
    expect(followupTargetOf(undefined)).toBeUndefined();
  });
});
