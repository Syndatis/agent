/**
 * @vitest-environment jsdom
 *
 * Reflection chats: the Reflect action opens one at a click, or offers the
 * latest ones and a new one once the session has some; a reflection chat
 * links the session it reflects on; a list marks one.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ReflectionSummary } from '../../src/lib/api';

let reflections: ReflectionSummary[] = [];
const listSpy = vi.fn(async (_id: string) => reflections);
const reflectSpy = vi.fn(async (_id: string, _params?: unknown) => 'refl-new');

vi.mock('../../src/lib/api', () => ({
  listReflections: (id: string) => listSpy(id),
  reflectOnSession: (id: string, params?: unknown) => reflectSpy(id, params),
}));

/* eslint-disable import-x/order -- deferred until after vi.mock so the component picks up the mocked api. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

import { ReflectControl, ReflectionBanner, ReflectionMark, reflectionTargetOf } from '../../src/components/Reflection';
/* eslint-enable import-x/order */

const summary = (id: string, title: string): ReflectionSummary => ({ id, title, status: 'idle', updatedAt: '2026-11-24T10:00:00Z', createdAt: '2026-11-24T09:00:00Z' });

afterEach(() => {
  cleanup();
  reflections = [];
  listSpy.mockClear();
  reflectSpy.mockReset().mockResolvedValue('refl-new');
});

async function mount(onOpenSession = vi.fn(), inline = false) {
  render(<ReflectControl sessionId="target" onOpenSession={onOpenSession} inline={inline} />);
  await act(async () => { await Promise.resolve(); });
  return onOpenSession;
}

describe('ReflectControl', () => {
  it('opens a reflection at a click when the session has none', async () => {
    const open = await mount();
    expect(listSpy).toHaveBeenCalledWith('target');
    expect(screen.queryByTestId('reflections-button')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('reflect-button')); });
    expect(reflectSpy).toHaveBeenCalledWith('target', undefined);
    expect(open).toHaveBeenCalledWith('refl-new');
  });

  it('offers the latest reflections and a new one once there are some', async () => {
    reflections = [summary('r2', 'Reflection: Parser'), summary('r1', 'Reflection: Parser (first)')];
    const open = await mount();
    expect(screen.getByTestId('reflections-button').textContent).toBe('Reflections (2)');

    await act(async () => { fireEvent.click(screen.getByTestId('reflect-button')); });
    // Nothing is created while there are reflections to pick from.
    expect(reflectSpy).not.toHaveBeenCalled();
    const first = screen.getByRole('link', { name: /^Open Reflection: Parser\W*idle$/ });
    expect(first.getAttribute('href')).toContain('session=r2');
    fireEvent.click(first);
    expect(open).toHaveBeenCalledWith('r2');
    expect(screen.queryByTestId('reflect-list')).toBeNull();

    await act(async () => { fireEvent.click(screen.getByTestId('reflections-button')); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'New reflection' })); });
    expect(reflectSpy).toHaveBeenCalledWith('target', undefined);
    expect(open).toHaveBeenLastCalledWith('refl-new');
  });

  it('says why a reflection could not be opened', async () => {
    reflectSpy.mockRejectedValueOnce(new Error('No text connection to run a reflection on.'));
    const open = await mount();
    await act(async () => { fireEvent.click(screen.getByTestId('reflect-button')); });
    expect(screen.getByRole('alert').textContent).toBe('Could not open a reflection: No text connection to run a reflection on.');
    expect(open).not.toHaveBeenCalled();
  });

  it('lists nothing when the server cannot say (an older server)', async () => {
    listSpy.mockRejectedValueOnce(new Error('404'));
    await mount();
    expect(screen.getByTestId('reflect-button')).toBeTruthy();
    expect(screen.queryByTestId('reflections-button')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('ReflectionBanner and ReflectionMark', () => {
  it('links the session reflected on and opens it through the client', () => {
    const open = vi.fn();
    render(<ReflectionBanner target={{ id: 'target', title: 'Parser refactor' }} onOpenSession={open} />);
    expect(screen.getByTestId('reflection-banner').textContent).toBe('Reflection onParser refactor');
    const link = screen.getByRole('link', { name: 'Parser refactor' });
    expect(link.getAttribute('href')).toContain('session=target');
    fireEvent.click(link);
    expect(open).toHaveBeenCalledWith('target');
  });

  it('marks a reflection in a list, naming what it reflects on', () => {
    render(<ReflectionMark target={{ id: 'target', title: 'Parser refactor' }} />);
    expect(screen.getByTestId('reflection-mark').getAttribute('title')).toBe('Reflection on Parser refactor');
  });

  it('reads the target from a snapshot’s metadata', () => {
    expect(reflectionTargetOf({ reflectionOf: { id: 't', title: 'T' } })).toEqual({ id: 't', title: 'T' });
    expect(reflectionTargetOf({ reflectionOf: { title: 'no id' } })).toBeUndefined();
    expect(reflectionTargetOf(undefined)).toBeUndefined();
  });
});
