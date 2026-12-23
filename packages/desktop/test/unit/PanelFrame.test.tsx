/**
 * @vitest-environment jsdom
 *
 * The server's panels as a dialog over the desktop and as a phone's screen,
 * whose header and back button the phone draws.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import PanelFrame from '../../src/components/PanelFrame';

afterEach(cleanup);

describe('PanelFrame', () => {
  it('is a dialog with its own title and Close, which a request in flight holds', () => {
    const onClose = vi.fn();
    const { rerender } = render(<PanelFrame title="Mesh" busy={false} onClose={onClose}>body</PanelFrame>);
    expect(screen.getByRole('dialog', { name: 'Mesh' }).textContent).toContain('body');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
    rerender(<PanelFrame title="Mesh" busy onClose={onClose}>body</PanelFrame>);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('fills a screen without a backdrop, a second title or Close, and keeps its actions', () => {
    render(<PanelFrame title="Mesh" variant="screen" busy={false} onClose={vi.fn()} actions={<button type="button">Save</button>}>body</PanelFrame>);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.getByRole('region', { name: 'Mesh' }).textContent).toBe('bodySave');
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  });
});
