import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MeshSettingsStore } from '../../../../src/services/mesh/settings.js';

let dir: string;
let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'syndatis-mesh-settings-')); file = join(dir, 'mesh.json'); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('MeshSettingsStore', () => {
  it('starts with safe defaults and keeps one identity', () => {
    const store = new MeshSettingsStore(file);
    expect(store.read()).toMatchObject({ enabled: true, peers: [], sharing: { execution: 'ask', projects: [], knowledge: true } });
    const { id } = store.identity();
    expect(new MeshSettingsStore(file).identity().id).toBe(id);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o077).toBe(0);
  });

  it('reads an unknown execution mode as off', () => {
    writeFileSync(file, JSON.stringify({ sharing: { execution: 'sometimes' }, nodes: { x: { execution: 'maybe' } } }));
    expect(new MeshSettingsStore(file).read()).toMatchObject({ sharing: { execution: 'off' }, nodes: { x: { execution: 'off' } } });
  });

  it('will not replace a file it cannot read', () => {
    writeFileSync(file, '{ broken');
    expect(() => new MeshSettingsStore(file).identity()).toThrow();
  });

  it('refuses bad values with a 400', () => {
    const store = new MeshSettingsStore(file);
    const bad = { status: 400 };
    for (const patch of [{ enabled: 'yes' }, { name: 'x'.repeat(61) }, { sharing: { execution: 'all' } }, { sharing: { projects: 'x' } }]) {
      expect(() => store.update(patch)).toThrow(expect.objectContaining(bad));
    }
    expect(() => store.addPeer({ url: 'x' })).toThrow(expect.objectContaining(bad));
    store.addPeer({ url: 'box:4040', apiKey: 'k' });
    expect(() => store.addPeer({ url: 'http://box:4040/', apiKey: 'k' })).toThrow('already on the list');
    expect(() => store.removePeer('nope')).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => store.updateNode('nope', {})).toThrow(expect.objectContaining(bad));
  });
});
