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
import { spawnSync } from 'child_process';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { beforeEach, describe, expect, test, vi } from 'vitest';

import {
  brokenReason,
  checkByName,
  checkPersonas,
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

  test('repairs an unparseable persona at the canonical path', () => {
    writePersona(source, 'researcher.json', { id: 'researcher', name: 'Researcher' });
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'researcher.json'), '{ "id": "resea');

    const result = provisionPersonas({ sourceDir: source, destDir: dest, log: silent });

    expect(result.repaired).toEqual(['researcher.json']);
    expect(readPersona(dest, 'researcher.json').id).toBe('researcher');
  });

  test('leaves a valid file declaring another id at the canonical path alone', () => {
    writePersona(source, 'researcher.json', { id: 'researcher', name: 'Researcher' });
    writePersona(dest, 'researcher.json', { id: 'my-own', name: 'Mine' });

    const result = provisionPersonas({ sourceDir: source, destDir: dest, log: silent });

    expect(result.skipped).toEqual(['researcher.json']);
    expect(readPersona(dest, 'researcher.json').id).toBe('my-own');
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

  test('repairs an empty or blank installed copy without force', () => {
    fs.writeFileSync(path.join(source, 'researcher.txt'), 'You are a researcher.');
    fs.writeFileSync(path.join(source, 'planner.txt'), 'You are a planner.');
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'researcher.txt'), '');
    fs.writeFileSync(path.join(dest, 'planner.txt'), ' \n\t\n');
    const lines: string[] = [];

    const result = provisionByName({
      label: 'persona prompt',
      sourceDir: source,
      destDir: dest,
      log: (line: string) => lines.push(line),
    });

    expect(result.repaired).toEqual(['planner.txt', 'researcher.txt']);
    expect(result.skipped).toEqual([]);
    expect(fs.readFileSync(path.join(dest, 'researcher.txt'), 'utf8')).toBe('You are a researcher.');
    expect(fs.readFileSync(path.join(dest, 'planner.txt'), 'utf8')).toBe('You are a planner.');
    expect(lines).toContain('Repaired persona prompt: researcher.txt (installed copy was empty)');
    expect(lines).toContain('Repaired persona prompt: planner.txt (installed copy was blank)');
  });

  test('repairs an installed workflow that is not valid JSON', () => {
    fs.writeFileSync(path.join(source, 'wf.json'), '{"name":"wf"}');
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'wf.json'), '{"name":"w');

    const result = provisionByName({ label: 'workflow file', sourceDir: source, destDir: dest, log: silent });

    expect(result.repaired).toEqual(['wf.json']);
    expect(fs.readFileSync(path.join(dest, 'wf.json'), 'utf8')).toBe('{"name":"wf"}');
  });

  test('does not replace a broken copy with a shipped file that is broken too', () => {
    fs.writeFileSync(path.join(source, 'p.txt'), '');
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'p.txt'), '');

    const result = provisionByName({ label: 'prompt', sourceDir: source, destDir: dest, log: silent });

    expect(result.repaired).toEqual([]);
    expect(result.skipped).toEqual(['p.txt']);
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

describe('brokenReason', () => {
  test('names empty, blank and unparseable files and passes usable ones', () => {
    fs.writeFileSync(path.join(source, 'empty.txt'), '');
    fs.writeFileSync(path.join(source, 'blank.txt'), '\n  \n');
    fs.writeFileSync(path.join(source, 'ok.txt'), 'not json, and fine for a prompt {');
    fs.writeFileSync(path.join(source, 'bad.json'), '{ nope');
    fs.writeFileSync(path.join(source, 'ok.json'), '{}');

    expect(brokenReason(path.join(source, 'empty.txt'))).toBe('empty');
    expect(brokenReason(path.join(source, 'blank.txt'))).toBe('blank');
    expect(brokenReason(path.join(source, 'ok.txt'))).toBeNull();
    expect(brokenReason(path.join(source, 'bad.json'))).toBe('not valid JSON');
    expect(brokenReason(path.join(source, 'ok.json'))).toBeNull();
  });
});

describe('checkByName / checkPersonas', () => {
  test('reports extra local files and duplicate persona ids without changing them', () => {
    writePersona(source, 'p.json', { id: 'p' });
    writePersona(dest, 'p.json', { id: 'p' });
    writePersona(dest, 'z-duplicate.json', { id: 'p' });
    writePersona(dest, 'local.json', { id: 'local' });
    fs.writeFileSync(path.join(dest, 'custom.txt'), 'local prompt');
    expect(checkPersonas({ sourceDir: source, destDir: dest }).findings).toEqual([
      { file: 'local.json', status: 'extra' },
      { file: 'z-duplicate.json', status: 'extra', detail: "duplicate id 'p'" },
    ]);
    expect(checkByName({ sourceDir: source, destDir: dest, filter: (f: string) => f.endsWith('.txt') }).findings)
      .toEqual([{ file: 'custom.txt', status: 'extra' }]);
    expect(fs.readFileSync(path.join(dest, 'custom.txt'), 'utf8')).toBe('local prompt');
  });

  test('does not repair files it cannot read', () => {
    fs.writeFileSync(path.join(source, 'p.txt'), 'shipped prompt');
    writePersona(source, 'p.json', { id: 'p' });
    writePersona(dest, 'p.json', { id: 'p', name: 'local persona' });
    fs.writeFileSync(path.join(dest, 'p.txt'), 'local prompt');
    const read = fs.readFileSync;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
      if (file === path.join(dest, 'p.txt') || file === path.join(dest, 'p.json')) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return (read as (...args: unknown[]) => unknown)(file, ...args);
    }) as typeof fs.readFileSync);
    try {
      expect(provisionByName({ label: 'prompt', sourceDir: source, destDir: dest, filter: (f: string) => f.endsWith('.txt'), log: silent }).skipped).toEqual(['p.txt']);
      expect(provisionPersonas({ sourceDir: source, destDir: dest, log: silent }).skipped).toEqual(['p.json']);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(path.join(dest, 'p.txt'), 'utf8')).toBe('local prompt');
    expect(readPersona(dest, 'p.json').name).toBe('local persona');
  });
  test('report missing, broken and differing copies, and write nothing', () => {
    for (const [file, text] of [['a.txt', 'A'], ['b.txt', 'B'], ['c.txt', 'C'], ['d.txt', 'D']]) {
      fs.writeFileSync(path.join(source, file), text);
    }
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'a.txt'), 'A');
    fs.writeFileSync(path.join(dest, 'b.txt'), '');
    fs.writeFileSync(path.join(dest, 'c.txt'), 'C, edited');
    const before = fs.readdirSync(dest).sort();

    const result = checkByName({ sourceDir: source, destDir: dest, filter: (f: string) => f.endsWith('.txt') });

    expect(result.same).toBe(1);
    expect(result.findings).toEqual([
      { file: 'b.txt', status: 'broken', detail: 'empty' },
      { file: 'c.txt', status: 'differs' },
      { file: 'd.txt', status: 'missing' },
    ]);
    expect(fs.readdirSync(dest).sort()).toEqual(before);
    expect(fs.readFileSync(path.join(dest, 'c.txt'), 'utf8')).toBe('C, edited');
  });

  test('match personas on their declared id', () => {
    writePersona(source, 'same.json', { id: 'same' });
    writePersona(source, 'moved.json', { id: 'moved' });
    writePersona(source, 'gone.json', { id: 'gone' });
    writePersona(source, 'torn.json', { id: 'torn' });
    fs.mkdirSync(dest, { recursive: true });
    fs.copyFileSync(path.join(source, 'same.json'), path.join(dest, 'same.json'));
    writePersona(dest, 'moved-x1.json', { id: 'moved', connectionId: 'mine' });
    fs.writeFileSync(path.join(dest, 'torn.json'), '');

    const result = checkPersonas({ sourceDir: source, destDir: dest });

    expect(result.same).toBe(1);
    expect(result.findings).toEqual([
      { file: 'gone.json', status: 'missing' },
      { file: 'moved.json', status: 'differs', detail: 'installed as moved-x1.json' },
      { file: 'torn.json', status: 'broken', detail: 'empty' },
    ]);
  });
});

describe('install.js --check', () => {
  const script = fileURLToPath(new URL('../../scripts/install.js', import.meta.url));
  const run = (home: string, ...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], {
      env: { ...process.env, HOME: home },
      encoding: 'utf8',
    });

  test('exits 1 on a missing install and creates nothing; 0 once installed', () => {
    const home = path.join(path.dirname(source), 'home');
    fs.mkdirSync(home);

    const missing = run(home, '--check');
    expect(missing.status).toBe(1);
    expect(missing.stdout).toMatch(/^missing  persona: researcher\.json$/m);
    expect(fs.readdirSync(home)).toEqual([]);

    expect(run(home).status).toBe(0);
    const clean = run(home, '--check');
    expect(clean.stdout).not.toMatch(/^(missing|broken|differs) /m);
    expect(clean.status).toBe(0);

    fs.writeFileSync(path.join(home, '.synagent', 'prompts', 'researcher.txt'), '');
    const broken = run(home, '--check');
    expect(broken.status).toBe(1);
    expect(broken.stdout).toMatch(/^broken   persona prompt: researcher\.txt \(empty\)$/m);

    expect(run(home).stdout).toContain('Repaired persona prompt: researcher.txt (installed copy was empty)');
    expect(run(home, '--check').status).toBe(0);
  });
});
