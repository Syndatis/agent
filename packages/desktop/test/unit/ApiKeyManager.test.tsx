/**
 * @vitest-environment jsdom
 *
 * The API Key Manager never shows the stored key in full: the box starts
 * empty and hides what is typed, and the stored key is named by its ends.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({ login: vi.fn(async (_key: string) => ({ sessionId: 's' })), setApiKey: vi.fn() }));
vi.mock('../../src/lib/api', () => api);

import ApiKeyManager from '../../src/components/ApiKeyManager';

const KEY = 'a'.repeat(8) + 'b'.repeat(48) + 'c'.repeat(8);

beforeEach(() => localStorage.setItem('syndatis.apiKey', KEY));
afterEach(() => { cleanup(); localStorage.clear(); vi.clearAllMocks(); });

test('starts with an empty password box and shows only the ends of the stored key', () => {
  const { container } = render(<ApiKeyManager />);
  const input = screen.getByLabelText('API Key:') as HTMLInputElement;
  expect(input.type).toBe('password');
  expect(input.value).toBe('');
  expect(container.textContent).not.toContain(KEY);
  expect(screen.getByText(`Stored API Key: ${'a'.repeat(8)}...${'c'.repeat(8)}`)).toBeTruthy();
  expect(api.setApiKey).toHaveBeenCalledWith(KEY);
});

test('tests the stored key when the box is empty, and clears the box once a key is stored', async () => {
  render(<ApiKeyManager />);
  fireEvent.click(screen.getByRole('button', { name: 'Test API Key' }));
  await waitFor(() => expect(api.login).toHaveBeenCalledWith(KEY));
  await screen.findByText('API key is valid and working!');

  const input = screen.getByLabelText('API Key:') as HTMLInputElement;
  fireEvent.change(input, { target: { value: ' new-key ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Store API Key' }));
  expect(localStorage.getItem('syndatis.apiKey')).toBe('new-key');
  expect(input.value).toBe('');
});
