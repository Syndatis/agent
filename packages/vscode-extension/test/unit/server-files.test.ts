import { describe, expect, it } from 'vitest';

import { folderItems, isLoopbackServer, languageIdFor } from '../../src/commands/server-files';

describe('isLoopbackServer', () => {
  it('takes only this machine’s addresses as local', () => {
    expect(isLoopbackServer('http://127.0.0.1:4040')).toBe(true);
    expect(isLoopbackServer('http://localhost:4040')).toBe(true);
    expect(isLoopbackServer('http://[::1]:4040')).toBe(true);
    expect(isLoopbackServer('http://192.168.1.5:4040')).toBe(false);
    expect(isLoopbackServer('not a url')).toBe(false);
  });
});

describe('languageIdFor', () => {
  it('maps the server’s language names onto VS Code’s', () => {
    expect(languageIdFor('text')).toBe('plaintext');
    expect(languageIdFor('bash')).toBe('shellscript');
    expect(languageIdFor('markup')).toBe('html');
    expect(languageIdFor('typescript')).toBe('typescript');
  });
});

describe('folderItems', () => {
  const listing = {
    path: '/w/repo',
    parent: '/w',
    entries: [
      { name: 'src', path: '/w/repo/src', type: 'dir' as const },
      { name: 'README.md', path: '/w/repo/README.md', type: 'file' as const, size: 2048 },
    ],
  };

  it('picking a directory: the folder itself, its parent and its folders, no files', () => {
    const rows = folderItems(listing, { pick: 'directory' });
    expect(rows.map((r) => r.action)).toEqual([
      { kind: 'use', path: '/w/repo' },
      { kind: 'open', path: '/w' },
      { kind: 'open', path: '/w/repo/src' },
    ]);
  });

  it('browsing files: no way above the root, files listed', () => {
    const rows = folderItems(listing, { pick: 'file', root: '/w/repo' });
    expect(rows.map((r) => r.action)).toEqual([
      { kind: 'open', path: '/w/repo/src' },
      { kind: 'file', path: '/w/repo/README.md' },
    ]);
  });
});
