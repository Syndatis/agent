import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { BUILTIN_PROFILES } from '../../src/lib/palette.js';
import { addColorProfile, DEFAULT_INSTANCE_TITLE, deleteColorProfile, getAppearance, getInstanceTitle, updateAppearance, updateColorProfile } from '../../src/services/appearance.js';

const seeds = BUILTIN_PROFILES[1].seeds;
const before = process.env.SYNDATIS_APPEARANCE_FILE;
let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'appearance-'));
  file = join(dir, 'appearance.json');
  process.env.SYNDATIS_APPEARANCE_FILE = file;
});
afterEach(() => {
  if (before === undefined) delete process.env.SYNDATIS_APPEARANCE_FILE;
  else process.env.SYNDATIS_APPEARANCE_FILE = before;
  rmSync(dir, { recursive: true, force: true });
});

const status = (run: () => unknown): number | undefined => {
  try {
    run();
  } catch (error) {
    return (error as { status?: number }).status;
  }
  return undefined;
};

describe('the instance appearance', () => {
  test('without a file: the default title, the default profile and the shipped profiles', () => {
    expect(getInstanceTitle()).toBe('Syndatis Agent');
    expect(getAppearance()).toEqual({ title: 'Syndatis Agent', defaultTitle: DEFAULT_INSTANCE_TITLE, activeProfile: 'syndatis', profiles: BUILTIN_PROFILES });
  });

  test('the title is one trimmed line of at most 60 characters; blank restores the default', () => {
    expect(updateAppearance({ title: '  Lab\n box\u0007 ' }).title).toBe('Lab box');
    expect(getInstanceTitle()).toBe('Lab box');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(status(() => updateAppearance({ title: 'x'.repeat(61) }))).toBe(400);
    expect(status(() => updateAppearance({ title: 7 }))).toBe(400);
    expect(getInstanceTitle()).toBe('Lab box');
    expect(updateAppearance({ title: '  ' }).title).toBe('Syndatis Agent');
  });

  test('a profile is saved, used, changed and deleted; deleting the one in use goes back to the default', () => {
    const { profile, appearance } = addColorProfile({ name: 'Night', seeds, activate: true, builtin: true });
    expect(profile).toEqual({ id: expect.stringMatching(/^night-/), name: 'Night', seeds });
    expect(appearance.activeProfile).toBe(profile.id);
    const changed = updateColorProfile(profile.id, { name: 'Late night', seeds: { ...seeds, accent: '#ff00aa' } });
    expect(changed.profiles.at(-1)).toMatchObject({ id: profile.id, name: 'Late night', seeds: { accent: '#ff00aa' } });
    const after = deleteColorProfile(profile.id);
    expect(after.activeProfile).toBe('syndatis');
    expect(after.profiles).toEqual(BUILTIN_PROFILES);
  });

  test('refuses what it cannot keep, each with its status', () => {
    expect(status(() => updateAppearance({ activeProfile: 'nope' }))).toBe(404);
    expect(status(() => updateAppearance(null))).toBe(400);
    expect(status(() => addColorProfile({ name: '', seeds }))).toBe(400);
    expect(status(() => addColorProfile({ name: 'Bad', seeds: { ...seeds, text: 'red;}' } }))).toBe(400);
    expect(status(() => updateColorProfile('forest', { name: 'Mine', seeds }))).toBe(409);
    expect(status(() => deleteColorProfile('syndatis'))).toBe(409);
    expect(status(() => deleteColorProfile('nope'))).toBe(404);
  });

  test('a file edited by hand keeps its usable parts; one that does not parse is never overwritten', () => {
    writeFileSync(file, JSON.stringify({ title: 'Box', activeProfile: 'gone', profiles: [{ id: 'a', name: 'A', seeds }, { id: 'b', name: 'B', seeds: { accent: 'red' } }, { id: 'forest', name: 'Fake', seeds }, null] }));
    expect(getAppearance()).toMatchObject({ title: 'Box', activeProfile: 'syndatis' });
    expect(getAppearance().profiles.map((p) => p.id)).toEqual([...BUILTIN_PROFILES.map((p) => p.id), 'a']);
    writeFileSync(file, '{ "title": ');
    // Readers keep the last contents that parsed.
    expect(getInstanceTitle()).toBe('Box');
    expect(() => updateAppearance({ title: 'New' })).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('{ "title": ');
  });
});
