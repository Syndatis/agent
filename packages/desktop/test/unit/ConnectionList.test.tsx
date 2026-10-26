/**
 * @vitest-environment jsdom
 *
 * A connection is deactivated and activated again from the list, rather than
 * deleted and recreated when it runs out of credit.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ConnectionList from '../../src/components/ConnectionList';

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
});
