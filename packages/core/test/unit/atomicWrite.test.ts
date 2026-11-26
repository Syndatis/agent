import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { writeFileAtomic, writeFileAtomicSync } from '../../src/lib/atomic-write.js';
import { configId, slugOf } from '../../src/services/ids.js';
import { withTimeout } from '../../src/services/timeouts.js';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-write-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('writeFileAtomic', () => {
  test('overlapping saves of one file land in call order and leave no temp files', async () => {
    const file = path.join(dir, 'memory.json');
    const long = JSON.stringify({ text: 'x'.repeat(2_000_000) });
    const short = JSON.stringify({ text: 'short' });
    await Promise.all([writeFileAtomic(file, long), writeFileAtomic(file, short)]);
    expect(fs.readFileSync(file, 'utf-8')).toBe(short);
    expect(fs.readdirSync(dir)).toEqual(['memory.json']);
  });

  test('a failed save keeps the previous file and removes its temp file', async () => {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, 'old');
    const missing = path.join(dir, 'no-such-dir', 'config.json');
    await expect(writeFileAtomic(missing, 'new')).rejects.toThrow(/ENOENT/);
    expect(fs.readFileSync(file, 'utf-8')).toBe('old');
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
  });

  test('a failure does not stall the next save of the same path', async () => {
    const file = path.join(dir, 'a.json');
    fs.mkdirSync(file);
    await expect(writeFileAtomic(file, 'one')).rejects.toThrow();
    fs.rmdirSync(file);
    await writeFileAtomic(file, 'two');
    expect(fs.readFileSync(file, 'utf-8')).toBe('two');
  });

  test.skipIf(process.platform === 'win32')('applies the mode it is given, and otherwise keeps the existing one', async () => {
    const secret = path.join(dir, 'secret.json');
    await writeFileAtomic(secret, '{}', { mode: 0o600 });
    expect(fs.statSync(secret).mode & 0o777).toBe(0o600);

    const script = path.join(dir, 'run.sh');
    fs.writeFileSync(script, 'echo 1', { mode: 0o750 });
    fs.chmodSync(script, 0o750);
    await writeFileAtomic(script, 'echo 2');
    expect(fs.statSync(script).mode & 0o777).toBe(0o750);

    writeFileAtomicSync(script, 'echo 3', { mode: 0o600 });
    expect(fs.statSync(script).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(script, 'utf-8')).toBe('echo 3');
  });

  test.skipIf(process.platform === 'win32')('replaces the target of a symlink, not the link', async () => {
    const real = path.join(dir, 'real.json');
    const link = path.join(dir, 'link.json');
    fs.writeFileSync(real, 'old');
    fs.symlinkSync(real, link);
    await writeFileAtomic(link, 'new');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, 'utf-8')).toBe('new');
    writeFileAtomicSync(link, 'newer');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, 'utf-8')).toBe('newer');
  });
});

describe('ids', () => {
  test('a name with no ASCII letter or digit gets an id that starts with its kind', () => {
    expect(configId('Модель', 'connection', 1)).toMatch(/^connection-[0-9a-f]{6}$/);
    expect(configId('日本語', 'persona', 1)).toMatch(/^persona-[0-9a-f]{6}$/);
    expect(configId('My Model', 'connection', 1)).toMatch(/^my-model-[0-9a-f]{6}$/);
    expect(() => configId('  ', 'workflow')).toThrow(/workflow name is required/);
  });

  test('two ids made from one name in the same millisecond differ', () => {
    const ids = new Set(Array.from({ length: 20 }, () => configId('Reviewer prompt', 'prompt', 1)));
    expect(ids.size).toBe(20);
  });

  test('slugOf cuts without leaving a trailing dash', () => {
    expect(slugOf('alpha beta gamma', { maxLength: 6 })).toBe('alpha');
    expect(slugOf('🙂', { fallback: 'rule' })).toBe('rule');
    expect(slugOf('🙂')).toBe('');
  });
});

describe('withTimeout', () => {
  test('rejects after the time and calls onTimeout; a settled call clears its timer', async () => {
    vi.useFakeTimers();
    try {
      const onTimeout = vi.fn();
      const pending = withTimeout(new Promise(() => undefined), 1000, { message: 'too slow', onTimeout });
      const assertion = expect(pending).rejects.toThrow('too slow');
      await vi.advanceTimersByTimeAsync(1000);
      await assertion;
      expect(onTimeout).toHaveBeenCalledTimes(1);

      await expect(withTimeout(Promise.resolve(7), 1000)).resolves.toBe(7);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
