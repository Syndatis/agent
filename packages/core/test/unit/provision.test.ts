/**
 * Tests for the install-time provisioning rules.
 *
 * The rule that matters: an already-installed persona is the user's, and
 * may carry local edits the shipped copy does not have (pinned connection
 * ids, tweaked prompts). Overwriting it silently would throw that away, so
 * it happens only under --force-overwrite. Personas are matched on the id
 * they declare rather than their filename, because the same persona can sit
 * under a UI-generated name and a filename-only check would install a
 * duplicate beside it.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { beforeEach, describe, expect, test } from 'vitest';

import {
  indexPersonaIds,
  provisionByName,
  provisionPersonas,
  readPersonaId,
} from '../../scripts/provision.js';

let source: string;
let dest: string;
const silent = (): void => {};

function writePersona(dir: string, file: string, persona: Record<string, unknown>): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), JSON.stringify(persona, null, 2));
}

function readPersona(dir: string, file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
}

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provision-'));
  source = path.join(root, 'shipped');
  dest = path.join(root, 'installed');
  fs.mkdirSync(source, { recursive: true });
});

describe('readPersonaId', () => {
  test('reads the declared id, not the filename', () => {
    writePersona(source, 'anything.json', { id: 'the-real-id', name: 'X' });
    expect(readPersonaId(path.join(source, 'anything.json'))).toBe('the-real-id');
  });

  test('returns null for unparseable or id-less files', () => {
    fs.writeFileSync(path.join(source, 'broken.json'), '{ not json');
    writePersona(source, 'noid.json', { name: 'X' });
    expect(readPersonaId(path.join(source, 'broken.json'))).toBeNull();
    expect(readPersonaId(path.join(source, 'noid.json'))).toBeNull();
  });
});

describe('indexPersonaIds', () => {
  test('indexes by declared id even when the filename disagrees', () => {
    writePersona(dest, 'coder-gxhocw.json', { id: 'coder-plus-plus', name: 'Coder++' });
    const index = indexPersonaIds(dest);
    expect([...index.keys()]).toEqual(['coder-plus-plus']);
    expect(index.get('coder-plus-plus')).toContain('coder-gxhocw.json');
  });

  test('is empty for a directory that does not exist yet', () => {
    expect(indexPersonaIds(path.join(dest, 'nope')).size).toBe(0);
  });
});

describe('provisionPersonas', () => {
  test('installs shipped personas under their id on a clean machine', () => {
    writePersona(source, 'simplecoder.json', { id: 'simplecoder', name: 'SimpleCoder' });
    const result = provisionPersonas({ sourceDir: source, destDir: dest, log: silent });

    expect(result.copied).toEqual(['simplecoder.json']);
    expect(fs.existsSync(path.join(dest, 'simplecoder.json'))).toBe(true);
  });

  test('names the installed file after the id, not the source filename', () => {
    writePersona(source, 'weird_name.json', { id: 'proper-id', name: 'X' });
    provisionPersonas({ sourceDir: source, destDir: dest, log: silent });

    // PersonaService resolves personas/<id>.json, so this is what makes the
    // persona loadable at all.
    expect(fs.existsSync(path.join(dest, 'proper-id.json'))).toBe(true);
    expect(fs.existsSync(path.join(dest, 'weird_name.json'))).toBe(false);
  });

  test('leaves an installed persona alone, preserving local edits', () => {
    writePersona(source, 'coder-plus-plus.json', {
      id: 'coder-plus-plus',
      name: 'Coder++',
      connectionId: '',
    });
    writePersona(dest, 'coder-plus-plus.json', {
      id: 'coder-plus-plus',
      name: 'Coder++',
      connectionId: 'my-real-connection',
    });

    const result = provisionPersonas({ sourceDir: source, destDir: dest, log: silent });

    expect(result.skipped).toEqual(['coder-plus-plus.json']);
    expect(readPersona(dest, 'coder-plus-plus.json').connectionId).toBe('my-real-connection');
  });

  test('adds a shipped subagent allowlist to a legacy installed persona', () => {
    writePersona(source, 'orchestrator.json', {
      id: 'orchestrator',
      name: 'Orchestrator',
      connectionId: '',
      allowedSubagents: ['coder-plus-plus', 'planner', 'researcher'],
    });
    writePersona(dest, 'orchestrator.json', {
      id: 'orchestrator',
      name: 'Locally customised Orchestrator',
      connectionId: 'my-real-connection',
    });

    const result = provisionPersonas({ sourceDir: source, destDir: dest, log: silent });
    const installed = readPersona(dest, 'orchestrator.json');

    expect(result.migrated).toEqual(['orchestrator.json']);
    expect(installed.allowedSubagents).toEqual(['coder-plus-plus', 'planner', 'researcher']);
    expect(installed.name).toBe('Locally customised Orchestrator');
    expect(installed.connectionId).toBe('my-real-connection');
  });

  test('preserves an explicit empty subagent allowlist', () => {
    writePersona(source, 'orchestrator.json', {
      id: 'orchestrator',
      allowedSubagents: ['coder-plus-plus'],
    });
    writePersona(dest, 'orchestrator.json', {
      id: 'orchestrator',
      allowedSubagents: [],
    });

    const result = provisionPersonas({ sourceDir: source, destDir: dest, log: silent });

    expect(result.migrated).toEqual([]);
    expect(result.skipped).toEqual(['orchestrator.json']);
    expect(readPersona(dest, 'orchestrator.json').allowedSubagents).toEqual([]);
  });

  test('recognises an installed persona under a different filename', () => {
    writePersona(source, 'coder-plus-plus.json', { id: 'coder-plus-plus', name: 'Coder++' });
    // What the UI produces: same persona, generated filename.
    writePersona(dest, 'coder-gxhocw.json', {
      id: 'coder-plus-plus',
      name: 'Coder++',
      connectionId: 'mine',
    });

    const result = provisionPersonas({ sourceDir: source, destDir: dest, log: silent });

    // A filename-only check would have installed a second copy here.
    expect(result.skipped).toEqual(['coder-plus-plus.json']);
    expect(fs.readdirSync(dest)).toEqual(['coder-gxhocw.json']);
  });

  test('force replaces the installed persona with the shipped one', () => {
    writePersona(source, 'coder-plus-plus.json', { id: 'coder-plus-plus', connectionId: '' });
    writePersona(dest, 'coder-plus-plus.json', { id: 'coder-plus-plus', connectionId: 'mine' });

    const result = provisionPersonas({
      sourceDir: source,
      destDir: dest,
      force: true,
      log: silent,
    });

    expect(result.overwritten).toEqual(['coder-plus-plus.json']);
    expect(readPersona(dest, 'coder-plus-plus.json').connectionId).toBe('');
  });

  test('force removes a stale duplicate holding the same id', () => {
    writePersona(source, 'coder-plus-plus.json', { id: 'coder-plus-plus', name: 'Coder++' });
    writePersona(dest, 'coder-gxhocw.json', { id: 'coder-plus-plus', name: 'Coder++' });

    const result = provisionPersonas({
      sourceDir: source,
      destDir: dest,
      force: true,
      log: silent,
    });

    // Leaving it would keep two files claiming one id — the duplicate the
    // force flag exists to resolve.
    expect(result.removed).toEqual(['coder-gxhocw.json']);
    expect(fs.readdirSync(dest)).toEqual(['coder-plus-plus.json']);
  });

  test('skips a shipped file with no usable id rather than crashing', () => {
    fs.writeFileSync(path.join(source, 'broken.json'), '{ not json');
    writePersona(source, 'fine.json', { id: 'fine', name: 'Fine' });

    const result = provisionPersonas({ sourceDir: source, destDir: dest, log: silent });

    expect(result.copied).toEqual(['fine.json']);
    expect(fs.existsSync(path.join(dest, 'broken.json'))).toBe(false);
  });

  test('is idempotent', () => {
    writePersona(source, 'a.json', { id: 'a', name: 'A' });
    provisionPersonas({ sourceDir: source, destDir: dest, log: silent });
    const second = provisionPersonas({ sourceDir: source, destDir: dest, log: silent });

    expect(second.copied).toEqual([]);
    expect(second.skipped).toEqual(['a.json']);
  });
});

describe('provisionByName', () => {
  test('copies matching files and honours the filter', () => {
    fs.writeFileSync(path.join(source, 'prompt.txt'), 'hello');
    fs.writeFileSync(path.join(source, 'persona.json'), '{}');

    const result = provisionByName({
      label: 'prompt',
      sourceDir: source,
      destDir: dest,
      filter: (f: string) => f.endsWith('.txt'),
      log: silent,
    });

    expect(result.copied).toEqual(['prompt.txt']);
    expect(fs.existsSync(path.join(dest, 'persona.json'))).toBe(false);
  });

  test('never overwrites without force', () => {
    fs.writeFileSync(path.join(source, 'p.txt'), 'shipped');
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'p.txt'), 'edited by the user');

    const result = provisionByName({
      label: 'prompt',
      sourceDir: source,
      destDir: dest,
      log: silent,
    });

    expect(result.skipped).toEqual(['p.txt']);
    expect(fs.readFileSync(path.join(dest, 'p.txt'), 'utf8')).toBe('edited by the user');
  });

  test('overwrites with force', () => {
    fs.writeFileSync(path.join(source, 'p.txt'), 'shipped');
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'p.txt'), 'edited by the user');

    const result = provisionByName({
      label: 'prompt',
      sourceDir: source,
      destDir: dest,
      force: true,
      log: silent,
    });

    expect(result.overwritten).toEqual(['p.txt']);
    expect(fs.readFileSync(path.join(dest, 'p.txt'), 'utf8')).toBe('shipped');
  });

  test('does nothing when the source directory is absent', () => {
    const result = provisionByName({
      label: 'x',
      sourceDir: path.join(source, 'missing'),
      destDir: dest,
      log: silent,
    });
    expect(result.copied).toEqual([]);
    expect(fs.existsSync(dest)).toBe(false);
  });
});
