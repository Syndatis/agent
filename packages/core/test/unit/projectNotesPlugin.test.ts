import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { describe, expect, test } from 'vitest';

import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import {
  createProjectNotesPlugin,
  readNotes,
  NOTES_RELATIVE_PATH,
} from '../../src/plugins/builtin/project-notes/index.js';

function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'notes-'));
}

function tools() {
  const plugin = createProjectNotesPlugin();
  const byName = Object.fromEntries(plugin.tools.map((t) => [t.name, t]));
  return { plugin, byName };
}

describe('project-notes plugin', () => {
  test('declares the project:notes ability over all three tools', () => {
    const { plugin } = tools();
    expect(plugin.abilities['project:notes'].sort()).toEqual([
      'notes_append',
      'notes_read',
      'notes_set_section',
    ]);
  });

  test('append creates the file with header + section; read round-trips', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.notes_append.executor({ section: 'Constraints', text: 'Always use the venv at /home/x/venv — never --break-system-packages' });
      await byName.notes_append.executor({ section: 'Constraints', text: 'Commit after each verified gate' });
      await byName.notes_append.executor({ section: 'Findings', text: 'istft_hop is 320, not 160' });
    });

    const doc = fs.readFileSync(path.join(dir, NOTES_RELATIVE_PATH), 'utf8');
    expect(doc).toContain('# Project Notes');
    expect(doc).toContain('## Constraints');
    expect(doc).toContain('- Always use the venv');
    expect(doc).toContain('- Commit after each verified gate');
    expect(doc).toContain('## Findings');

    const section = await runWithWorkingDirectory(dir, () =>
      byName.notes_read.executor({ section: 'Constraints' }),
    );
    expect(section).toContain('venv');
    expect(section).not.toContain('istft_hop');
  });

  test('set_section replaces one section and leaves the rest intact', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.notes_append.executor({ section: 'Constraints', text: 'keep me' });
      await byName.notes_append.executor({ section: 'Progress', text: 'old status' });
      await byName.notes_set_section.executor({
        section: 'Progress',
        content: 'M1 adapter parity: PASS (rel_l2 5.6e-7)\nM2 DiT: in progress',
      });
    });
    const doc = readNotes(dir);
    expect(doc).toContain('- keep me');
    expect(doc).not.toContain('old status');
    expect(doc).toContain('M1 adapter parity: PASS');
  });

  test('reading a missing section lists what exists', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.notes_append.executor({ section: 'Decisions', text: 'x' });
      const out = await byName.notes_read.executor({ section: 'Nope' });
      expect(out).toContain('no section "Nope"');
      expect(out).toContain('Decisions');
    });
  });

  test('tools refuse to run without a project directory', async () => {
    const { byName } = tools();
    await expect(
      byName.notes_append.executor({ section: 'S', text: 't' }),
    ).rejects.toThrow(/project directory/);
  });
});
