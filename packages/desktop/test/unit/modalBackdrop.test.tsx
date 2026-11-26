/**
 * @vitest-environment jsdom
 *
 * A modal's backdrop dismisses on a press that starts and ends on it, never
 * on a text selection dragged out of a field, and Escape closes only the
 * topmost modal.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ModalBackdrop from '../../src/components/ModalBackdrop';

afterEach(cleanup);

function press(down: Element, up: Element) {
  fireEvent.mouseDown(down);
  fireEvent.mouseUp(up);
  // The browser sends the click to the nearest common ancestor of both targets.
  const common = down.contains(up) ? down : up.contains(down) ? up : up.parentElement!;
  fireEvent.click(common);
}

describe('ModalBackdrop', () => {
  it('dismisses on a press on the backdrop, not on one that started inside', () => {
    const onDismiss = vi.fn();
    render(
      <ModalBackdrop onDismiss={onDismiss}>
        <div role="dialog"><input aria-label="Prompt" /></div>
      </ModalBackdrop>,
    );
    const backdrop = screen.getByRole('dialog').parentElement!;
    const field = screen.getByLabelText('Prompt');

    press(field, backdrop);
    expect(onDismiss).not.toHaveBeenCalled();
    press(field, field);
    expect(onDismiss).not.toHaveBeenCalled();
    press(backdrop, backdrop);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('ignores presses and Escape while disabled', () => {
    const onDismiss = vi.fn();
    render(<ModalBackdrop onDismiss={onDismiss} disabled><div role="dialog" /></ModalBackdrop>);
    const backdrop = screen.getByRole('dialog').parentElement!;
    press(backdrop, backdrop);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('closes only the topmost modal on Escape, and not one whose content handled it', () => {
    const outer = vi.fn();
    const inner = vi.fn();
    // The inner modal opens from the outer one, after it.
    const { rerender } = render(
      <ModalBackdrop onDismiss={outer}>
        <div role="dialog" aria-label="outer" />
      </ModalBackdrop>,
    );
    rerender(
      <ModalBackdrop onDismiss={outer}>
        <div role="dialog" aria-label="outer" />
        <ModalBackdrop onDismiss={inner}>
          <div role="dialog" aria-label="inner"><button type="button">menu</button></div>
        </ModalBackdrop>
      </ModalBackdrop>,
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();

    // A dropdown that closes on Escape calls preventDefault; the modal stays.
    const menu = screen.getByRole('button', { name: 'menu' });
    menu.addEventListener('keydown', (event) => event.preventDefault());
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(inner).toHaveBeenCalledTimes(1);

    rerender(
      <ModalBackdrop onDismiss={outer}>
        <div role="dialog" aria-label="outer" />
      </ModalBackdrop>,
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it('without onDismiss keeps Escape from reaching the modal beneath', () => {
    const outer = vi.fn();
    const { rerender } = render(<ModalBackdrop onDismiss={outer}><div /></ModalBackdrop>);
    rerender(
      <ModalBackdrop onDismiss={outer}>
        <div />
        <ModalBackdrop><div role="dialog" /></ModalBackdrop>
      </ModalBackdrop>,
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(outer).not.toHaveBeenCalled();
  });

  it('closes the inner modal on Escape when both mount together', () => {
    // Effects run child first, so the inner backdrop registers before the outer one.
    const outer = vi.fn();
    const inner = vi.fn();
    render(
      <ModalBackdrop onDismiss={outer}>
        <ModalBackdrop onDismiss={inner}><div role="dialog" /></ModalBackdrop>
      </ModalBackdrop>,
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });
});
