/**
 * The Tauri shell's content security policies. A `--debug` build embeds
 * `devCsp`, not `csp` (tauri-codegen prefers it whenever the crate is
 * built in the dev profile), and the first Android debug APK shipped with a
 * dev policy whose connect-src stopped at 127.0.0.1: every fetch to the
 * user's LAN server was refused inside the webview as "Failed to fetch".
 * Both policies must allow the same remote servers.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const conf = JSON.parse(readFileSync(join(__dirname, '../../src-tauri/tauri.conf.json'), 'utf8')) as {
  app: { security: { csp: string; devCsp: string } };
};

function directive(policy: string, name: string): string[] {
  const part = policy
    .split(';')
    .map((p) => p.trim())
    .find((p) => p.startsWith(`${name} `));
  return part ? part.split(/\s+/).slice(1) : [];
}

describe('tauri.conf.json content security policies', () => {
  for (const key of ['csp', 'devCsp'] as const) {
    it(`${key} lets the app reach a remote server over http, https and websockets`, () => {
      const sources = directive(conf.app.security[key], 'connect-src');
      for (const scheme of ['http:', 'https:', 'ws:', 'wss:']) expect(sources, key).toContain(scheme);
      // The IPC bridge must stay reachable too.
      expect(sources, key).toContain('ipc:');
    });
  }

  for (const key of ['csp', 'devCsp'] as const) {
    it(`${key} lets the project folder frame a deliverable or a file's object URL`, () => {
      // Without frame-src the policy falls back to default-src 'self', and an
      // HTML or PDF preview from the server (or a blob:) shows nothing.
      const sources = directive(conf.app.security[key], 'frame-src');
      for (const source of ['blob:', 'http:', 'https:']) expect(sources, key).toContain(source);
    });
  }

  it('grants the HTTP plugin any host on any port, over http and https', () => {
    // URLPattern semantics: a pattern without a port matches only the scheme's
    // default port, so `http://**` refused `http://192.0.2.10:3333` while
    // looking permissive. `*:*` is any host, any port.
    const caps = JSON.parse(readFileSync(join(__dirname, '../../src-tauri/capabilities/default.json'), 'utf8')) as {
      permissions: Array<string | { identifier: string; allow?: Array<{ url: string }> }>;
    };
    const http = caps.permissions.find((p): p is { identifier: string; allow?: Array<{ url: string }> } => typeof p !== 'string' && p.identifier === 'http:default');
    expect(http?.allow?.map((a) => a.url)).toEqual(['http://*:*', 'https://*:*']);
  });

  it('never lets the mobile transcript shrink its rows to fit', () => {
    // A column flexbox shrinks overflowing children; a clipping bubble has no
    // automatic minimum height, so with many delegations every bubble between
    // two cards collapsed to a sliver. The list scrolls; nothing in it shrinks.
    const css = readFileSync(join(__dirname, '../../src/mobile/mobile.module.css'), 'utf8');
    expect(css).toMatch(/\.scroll > \* \{[^}]*flex-shrink: 0;/);
  });
});
