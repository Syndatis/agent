/**
 * @vitest-environment jsdom
 *
 * Links in a chat message: a deliverable or artifact link is written on the
 * server's own address (127.0.0.1 by default), which a phone or another
 * machine cannot open, so the message moves it onto the server this client
 * talks to. Web links open outside the chat.
 */
import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { MessageTextBlock } from '../../src/components/Message';
import { rememberServerUrl } from '../../src/lib/server-address';

const TOKEN = 'Tok3nForTestsOnly0123456789abcde';
const PATH = `/api/deliverables/sess_1000000000000_00000000/${TOKEN}/ltx-chain-v2/chain-prefix-music.mp4`;
const WRITTEN = `http://127.0.0.1:4040${PATH}`;

afterEach(cleanup);

describe('links in a message', () => {
  it('moves a bare deliverable link, and the text showing it, onto the client\'s server', () => {
    rememberServerUrl('http://192.168.0.10:3333');
    render(<MessageTextBlock text={`Here it is: ${WRITTEN}`} />);
    const link = screen.getByRole('link');
    expect(link.getAttribute('href')).toBe(`http://192.168.0.10:3333${PATH}`);
    expect(link.textContent).toBe(`http://192.168.0.10:3333${PATH}`);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('keeps a labelled link\'s text and moves its target', () => {
    rememberServerUrl('https://phone-reachable.example');
    render(<MessageTextBlock text={`[the music](${WRITTEN})`} />);
    const link = screen.getByRole('link', { name: 'the music' });
    expect(link.getAttribute('href')).toBe(`https://phone-reachable.example${PATH}`);
  });

  it('leaves other links where they point', () => {
    rememberServerUrl('http://192.168.0.10:3333');
    render(<MessageTextBlock text="See [the docs](https://example.com/docs)." />);
    const link = screen.getByRole('link', { name: 'the docs' });
    expect(link.getAttribute('href')).toBe('https://example.com/docs');
    expect(link.getAttribute('target')).toBe('_blank');
  });
});
