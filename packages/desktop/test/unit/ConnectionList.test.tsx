/**
 * @vitest-environment jsdom
 *
 * A connection is deactivated and activated again from the list, rather than
 * deleted and recreated when it runs out of credit.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ConnectionList, { nativeDefaultLine } from '../../src/components/ConnectionList';

afterEach(cleanup);

describe('ConnectionList', () => {
  it('marks a deactivated connection and toggles it either way', () => {
    const onSetActive = vi.fn();
    render(
      <ConnectionList
        connections={[
          { id: 'go', name: 'Go plan', provider: 'openai-compatible', model: 'm' },
          { id: 'step', name: 'StepFun', provider: 'openai-compatible', model: 's', active: false },
        ]}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onDuplicate={vi.fn()}
        onCreateNew={vi.fn()}
        onSetActive={onSetActive}
      />,
    );
    const [go, step] = screen.getAllByTestId('connection-card');
    expect(go.textContent).not.toContain('Inactive');
    expect(step.textContent).toContain('Inactive');
    fireEvent.click(screen.getByRole('button', { name: 'Deactivate' }));
    expect(onSetActive).toHaveBeenLastCalledWith('go', false);
    fireEvent.click(screen.getByRole('button', { name: 'Activate' }));
    expect(onSetActive).toHaveBeenLastCalledWith('step', true);
  });

  it('pins a text connection as the native default, never a CLI one, and says what is used meanwhile', () => {
    // sess_1000000000000_00000000: the star was on Claude Code, nothing was
    // pinned, and every title went to the first text connection on disk.
    const connections = [
      { id: 'cc', name: 'Opus', provider: 'claude-code' },
      { id: 'mistral', name: 'Mistral', provider: 'mistral', model: 'large' },
      { id: 'go', name: 'Go plan', provider: 'openai-compatible', model: 'm' },
    ] as never[];
    const onSetNativeDefault = vi.fn();
    const { rerender } = render(
      <ConnectionList
        connections={connections}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onDuplicate={vi.fn()}
        onCreateNew={vi.fn()}
        nativeDefault={{ id: null, effectiveId: 'mistral', source: 'first-active' }}
        onSetNativeDefault={onSetNativeDefault}
      />,
    );
    expect(screen.getByTestId('native-default-line').textContent).toContain('“Mistral” only because it is the first active text connection');
    const pins = screen.getAllByTestId('native-default-toggle');
    expect(pins).toHaveLength(2);
    const [, , goCard] = screen.getAllByTestId('connection-card');
    fireEvent.click(goCard.querySelector('[data-testid="native-default-toggle"]')!);
    expect(onSetNativeDefault).toHaveBeenLastCalledWith('go');

    rerender(
      <ConnectionList
        connections={connections}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onDuplicate={vi.fn()}
        onCreateNew={vi.fn()}
        nativeDefault={{ id: 'go', effectiveId: 'go', source: 'native' }}
        onSetNativeDefault={onSetNativeDefault}
      />,
    );
    expect(screen.getByTestId('native-default-line').textContent).toContain('“Go plan”, the default native connection');
    const pressed = screen.getAllByTestId('native-default-toggle').filter((b) => b.getAttribute('aria-pressed') === 'true');
    expect(pressed).toHaveLength(1);
    fireEvent.click(pressed[0]);
    expect(onSetNativeDefault).toHaveBeenLastCalledWith(null);
  });

  it('names a pinned connection it cannot use', () => {
    const line = nativeDefaultLine(
      { id: 'go', effectiveId: 'mistral', source: 'first-active' },
      [{ id: 'go', name: 'Go plan', provider: 'openai-compatible' }, { id: 'mistral', name: 'Mistral', provider: 'mistral' }],
    );
    expect(line).toMatch(/^“Go plan” is chosen as the native default but cannot be used/);
    expect(nativeDefaultLine({ id: null, effectiveId: null, source: 'none' }, [])).toContain('No active text connection');
  });
});
