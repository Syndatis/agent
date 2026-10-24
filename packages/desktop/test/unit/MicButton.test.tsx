/**
 * @vitest-environment jsdom
 *
 * The microphone says why it cannot dictate. A Tauri plugin rejects with a
 * plain `{ message, code }` object; shown with `String()`, the phone's
 * microphone said only "[object Object]".
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { errorText } from '../../src/lib/error-text';
import type { SpeechBackend } from '../../src/lib/speech';
import { MicButton } from '../../src/mobile/MicButton';

afterEach(cleanup);

describe('errorText', () => {
  it('reads an Error, a string, and a plugin rejection object', () => {
    expect(errorText(new Error('boom'))).toBe('boom');
    expect(errorText('plain')).toBe('plain');
    expect(errorText({ code: 'unavailable', message: 'No speech recognition service is installed on this device.' }))
      .toBe('No speech recognition service is installed on this device.');
    expect(errorText({ error: 'denied' })).toBe('denied');
    expect(errorText({ code: 7 })).toBe('{"code":7}');
  });
});

describe('MicButton', () => {
  it("shows a failed start's own message", async () => {
    const backend = {
      kind: 'native',
      availability: async () => ({ available: true }),
      start: vi.fn(async () => {
        throw { code: 'permission-denied', message: 'Microphone permission was denied.' };
      }),
      stop: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
    } as unknown as SpeechBackend;
    const onError = vi.fn();
    render(<MicButton backend={backend} onInterim={vi.fn()} onResult={vi.fn()} onError={onError} />);
    fireEvent.click(screen.getByTestId('mic-button'));
    await waitFor(() => expect(onError).toHaveBeenCalledWith('Microphone permission was denied.'));
    expect(screen.getByTestId('mic-button').getAttribute('data-state')).toBe('idle');
  });
});
