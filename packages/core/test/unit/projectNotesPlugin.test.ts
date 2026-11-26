import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';

import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import {
  appendProjectContext,
  CLAUDE_CODE_GUIDANCE_FILES,
  createProjectNotesPlugin,
  fitGuidanceToCap,
  fitNotesToCap,
  readNotes,
  readProjectGuidance,
  NOTES_RELATIVE_PATH,
} from '../../src/plugins/builtin/project-notes/index.js';

// Projects sit under a folder the test makes, named as a ceiling, so a
// checkout above the temp directory (a stray /tmp/.git) is never found.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-root-'));
const savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
beforeAll(() => { process.env.GIT_CEILING_DIRECTORIES = scratch; });
afterAll(() => {
  if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
  fs.rmSync(scratch, { recursive: true, force: true });
});

function tmpProject(): string {
  return fs.mkdtempSync(path.join(scratch, 'notes-'));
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

  test('a repeated heading loses nothing: append adds to it, read joins it, set_section replaces all of it', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    const file = path.join(dir, NOTES_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const original = '# Project Notes\n\n## Constraints\n- never push to main\n\n## Findings\n- a\n\n## Constraints\n- use the venv\n';
    fs.writeFileSync(file, original);
    await runWithWorkingDirectory(dir, async () => {
      await byName.notes_append.executor({ section: 'Findings', text: 'b' });
      expect(readNotes(dir)).toBe(original.replace('- a\n', '- a\n- b\n'));
      await byName.notes_append.executor({ section: 'Constraints', text: 'ask before restarting' });
      expect(readNotes(dir)).toContain('- never push to main\n');
      expect(readNotes(dir).endsWith('- use the venv\n- ask before restarting\n')).toBe(true);
      expect(await byName.notes_read.executor({ section: 'Constraints' })).toBe(
        '## Constraints\n- never push to main\n- use the venv\n- ask before restarting\n');
      await byName.notes_set_section.executor({ section: 'Constraints', content: '- only this' });
    });
    expect(readNotes(dir)).toBe('# Project Notes\n\n## Constraints\n- only this\n\n## Findings\n- a\n- b\n');
  });

  test('a ## line inside a code fence is not a section', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    const file = path.join(dir, NOTES_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '# Project Notes\n\n## Findings\n```md\n## Findings\n- quoted\n```\n- real\n');
    await runWithWorkingDirectory(dir, async () => {
      await byName.notes_append.executor({ section: 'Findings', text: 'new' });
    });
    expect(readNotes(dir)).toBe('# Project Notes\n\n## Findings\n```md\n## Findings\n- quoted\n```\n- real\n- new\n');
  });

  test('an entry that would start a section of its own is refused', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.notes_append.executor({ section: 'Findings', text: 'a' });
      await expect(byName.notes_append.executor({ section: 'Findings', text: 'b\n## Constraints\n- c' })).rejects.toThrow(/new section/);
      await expect(byName.notes_set_section.executor({ section: 'Progress', content: '- x\n## Other\n- y' })).rejects.toThrow(/new section/);
      // A body that repeats its own heading, or a ### sub-heading, is fine.
      await byName.notes_set_section.executor({ section: 'Progress', content: '## Progress\n### Step 1\n- done' });
      await byName.notes_append.executor({ section: 'Findings', text: 'code:\n```sh\n# comment\n```' });
    });
    expect(readNotes(dir)).toBe('# Project Notes\n\n> Persistent agent memory for this project. Survives context compaction,\n' +
      '> session restarts and model switches — record anything that must not be\n' +
      '> forgotten: user constraints, verified findings, decisions, progress.\n\n' +
      '## Findings\n- a\n- code:\n```sh\n# comment\n```\n\n## Progress\n### Step 1\n- done\n');
  });

  test('tools refuse to run without a project directory', async () => {
    const { byName } = tools();
    await expect(
      byName.notes_append.executor({ section: 'S', text: 't' }),
    ).rejects.toThrow(/project directory/);
  });
});

/** The text between a block's opening tag and its closing tag. */
function block(prompt: string, tag: string): string {
  const open = prompt.indexOf(`<${tag} `);
  const start = prompt.indexOf('>\n', open) + 2;
  return prompt.slice(start, prompt.indexOf(`\n</${tag}>`, start));
}

/** 1-based line number of the first line equal to `text`. */
function lineOf(doc: string, text: string): number {
  return doc.split('\n').indexOf(text) + 1;
}

/** A notes file shaped like a real one: entries are appended to each section's end. */
function bigNotes(): string {
  const section = (name: string, n: number) =>
    [`## ${name}`, ...Array.from({ length: n }, (_, i) => `- ${name} entry ${i + 1}: ${'x'.repeat(180)}`)].join('\n');
  return [
    '# Project Notes',
    '',
    '## Constraints',
    '- Never use /tmp.',
    '- Always ask before restarting the server.',
    '',
    section('Findings', 120),
    section('Progress', 100),
    section('Known Issues', 80),
  ].join('\n');
}

describe('project context over the cap', () => {
  const dirs: string[] = [];
  const tracked = (dir: string) => (dirs.push(dir), dir);
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('many sections and small caps cannot exceed the prompt budget', () => {
    const constraints = '# Project Notes\n## Constraints\n- Keep this constraint.\n';
    const doc = constraints + Array.from({ length: 180 }, (_, i) => `## Section ${i}\n${'entry '.repeat(50)}`).join('\n');
    for (const cap of [0, 64, 300, 1_000, 24_000]) {
      expect(fitNotesToCap(doc, cap).length).toBeLessThanOrEqual(cap);
      expect(fitGuidanceToCap(doc, cap).length).toBeLessThanOrEqual(cap);
      if (cap >= 1_000) expect(fitNotesToCap(doc, cap)).toContain(constraints.trim());
    }
  });

  test('an oversized newest entry keeps its end and identifies the partial line', () => {
    const doc = `## Findings\n${'old '.repeat(4_000)}NEWEST-END`;
    const fitted = fitNotesToCap(doc, 1_000);
    expect(fitted.length).toBeLessThanOrEqual(1_000);
    expect(fitted).toContain('line 2 partially shown');
    expect(fitted.endsWith('NEWEST-END')).toBe(true);
  });

  test('an under-cap file is injected unchanged', () => {
    const dir = tracked(tmpProject());
    fs.mkdirSync(path.join(dir, '.synagent'));
    fs.writeFileSync(path.join(dir, NOTES_RELATIVE_PATH), '# Project Notes\n\n## Constraints\n- keep\n');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Guide\n\n- use pnpm\n');
    const prompt = appendProjectContext('BASE', dir).prompt;
    expect(block(prompt, 'project-notes')).toBe('# Project Notes\n\n## Constraints\n- keep');
    expect(block(prompt, 'project-guidance')).toBe('# Guide\n\n- use pnpm');
    expect(prompt).not.toContain('…[');
  });

  test('notes keep Constraints whole and every section its newest entries, with the cut named by line', () => {
    const notes = bigNotes();
    expect(notes.length).toBeGreaterThan(55_000);
    const cap = 24_000;
    const fitted = fitNotesToCap(notes, cap);
    expect(fitted.length).toBeLessThanOrEqual(cap);

    expect(fitted).toContain('## Constraints\n- Never use /tmp.\n- Always ask before restarting the server.');
    for (const name of ['Findings', 'Progress', 'Known Issues']) expect(fitted).toContain(`\n## ${name}\n…[older entries not shown: lines `);
    // The newest entry of each section, and the file's last line verbatim.
    expect(fitted).toContain('- Findings entry 120: ');
    expect(fitted).toContain('- Progress entry 100: ');
    expect(fitted.endsWith(notes.split('\n').at(-1)!)).toBe(true);
    // The oldest are left out, and the marker's range starts right under the heading.
    expect(fitted).not.toContain('- Progress entry 1: ');
    const progressBody = lineOf(notes, '## Progress') + 1;
    expect(fitted).toMatch(new RegExp(`## Progress\\n…\\[older entries not shown: lines ${progressBody}-\\d+ of \\.synagent/notes\\.md`));
    // The range ends right before the first entry still shown.
    const [, to] = /## Progress\n…\[older entries not shown: lines \d+-(\d+)/.exec(fitted)!;
    const firstShown = notes.split('\n')[Number(to)];
    expect(fitted).toContain(`]\n${firstShown}`);
  });

  test('a subheading inside the cut is listed with its line number', () => {
    const notes = bigNotes().replace('## Findings\n', '## Findings\n### Early findings\n');
    const fitted = fitNotesToCap(notes, 24_000);
    expect(fitted).not.toContain('\n### Early findings\n');
    expect(fitted).toContain(`Headings there:\nL${lineOf(notes, '### Early findings')} ### Early findings]`);
  });

  test('a file of preamble only keeps its newest lines', () => {
    const doc = Array.from({ length: 400 }, (_, i) => `line ${i + 1} ${'y'.repeat(100)}`).join('\n');
    const fitted = fitNotesToCap(doc, 5_000);
    expect(fitted.length).toBeLessThanOrEqual(5_000);
    expect(fitted).toMatch(/^…\[older entries not shown: lines 1-\d+ of \.synagent\/notes\.md/);
    expect(fitted).toContain('line 400 ');
  });

  test('AGENTS.md keeps its head and maps every cut heading once, code fences ignored', () => {
    const parts = ['# Guide', '', '## Commands', '```bash', '# Build', 'pnpm build', '```'];
    for (let i = 1; i <= 40; i++) parts.push('', `### Topic ${i}`, ...Array.from({ length: 12 }, () => 'z'.repeat(90)));
    parts.push('', '## Last Section', 'the end');
    const doc = parts.join('\n');
    const cap = 12_000;
    const fitted = fitGuidanceToCap(doc, cap);
    expect(fitted.length).toBeLessThanOrEqual(cap);
    expect(fitted.startsWith('# Guide\n\n## Commands\n```bash\n# Build')).toBe(true);
    const marker = fitted.slice(fitted.indexOf('\n…[AGENTS.md truncated'));
    const [, from, to] = /lines (\d+)-(\d+)/.exec(marker)!;
    expect(Number(to)).toBe(doc.split('\n').length);
    const headingLines = doc.split('\n').map((l, i) => [l, i + 1] as const)
      .filter(([l, n]) => /^#{1,6} /.test(l) && l !== '# Build' && n >= Number(from));
    for (const [text, n] of headingLines) {
      expect(marker.split(`L${n} ${text}\n`).length + marker.split(`L${n} ${text}]`).length - 2).toBe(1);
    }
    expect(marker).not.toContain('# Build');
    expect(marker).toMatch(/L\d+ ### Topic \d+ \(continued\)/);
  });

  test('line numbers count the blank lines trimmed off the top of the file', () => {
    const dir = tracked(tmpProject());
    const body = Array.from({ length: 40 }, (_, i) => `## S${i}\n${'w'.repeat(500)}`).join('\n');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), `\n\n\n${body}\n`);
    const prompt = appendProjectContext('BASE', dir, { agentsMdCap: 10_000 }).prompt;
    const guidance = block(prompt, 'project-guidance');
    expect(guidance.length).toBeLessThanOrEqual(10_000);
    // `## S39` is the 79th line of the text, after three blank lines.
    expect(guidance).toContain('L82 ## S39]');
  });

  test('CLAUDE.md is read beside AGENTS.md and both are guidelines under the user', () => {
    const dir = tracked(tmpProject());
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '- use pnpm\n');
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '- never write to /tmp\n');
    const context = appendProjectContext('BASE', dir);
    expect(context.guidanceFiles).toEqual(['AGENTS.md', 'CLAUDE.md']);
    expect(context.hasAgentsMd).toBe(true);
    expect(context.prompt).toContain('<project-guidance source="AGENTS.md">\n- use pnpm\n</project-guidance>');
    expect(context.prompt).toContain('<project-guidance source="CLAUDE.md">\n- never write to /tmp\n</project-guidance>');
    expect(context.prompt).toContain('Treat them as guidelines for every task here');
    expect(context.prompt).toContain("unless the user's rules or the user's own request say otherwise");
  });

  test('CLAUDE.md alone is read, and .claude/CLAUDE.md with it', () => {
    const dir = tracked(tmpProject());
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '- root rule\n');
    fs.writeFileSync(path.join(dir, '.claude', 'CLAUDE.md'), '- nested rule\n');
    expect(readProjectGuidance(dir).map((f) => f.label)).toEqual(['CLAUDE.md', path.join('.claude', 'CLAUDE.md')]);
    expect(appendProjectContext('BASE', dir).prompt).toContain('Treat them as guidelines');
  });

  test('a CLAUDE.md that is a symlink, a copy or an import of AGENTS.md is read once', () => {
    for (const write of [
      (dir: string) => fs.symlinkSync('AGENTS.md', path.join(dir, 'CLAUDE.md')),
      (dir: string) => fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '\n- use pnpm\n\n'),
      (dir: string) => fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '@AGENTS.md\n'),
      (dir: string) => fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '<!-- see AGENTS -->\n@./AGENTS.md\n'),
    ]) {
      const dir = tracked(tmpProject());
      fs.writeFileSync(path.join(dir, 'AGENTS.md'), '- use pnpm\n');
      write(dir);
      const context = appendProjectContext('BASE', dir);
      expect(context.guidanceFiles).toEqual(['AGENTS.md']);
      expect(context.prompt).toContain('Treat it as guidelines');
    }
    // An import of something else is the file's own content.
    const dir = tracked(tmpProject());
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '- use pnpm\n');
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '@docs/style.md\n');
    expect(readProjectGuidance(dir).map((f) => f.label)).toEqual(['AGENTS.md', 'CLAUDE.md']);
  });

  test('a checkout\'s files apply in its subfolders, root first, labelled for fs_read', () => {
    const root = tracked(tmpProject());
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '- root\n');
    const pkg = path.join(root, 'packages', 'core');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'CLAUDE.md'), '- package\n');
    expect(readProjectGuidance(pkg).map((f) => f.label)).toEqual([path.join('..', '..', 'AGENTS.md'), 'CLAUDE.md']);
    // Outside a checkout only the folder itself counts.
    const loose = tracked(tmpProject());
    fs.writeFileSync(path.join(loose, 'AGENTS.md'), '- loose\n');
    const sub = path.join(loose, 'sub');
    fs.mkdirSync(sub);
    expect(readProjectGuidance(sub)).toEqual([]);
  });

  test('CLAUDE.local.md is read at each level after the shared files, once, and capped like them', () => {
    const root = tracked(tmpProject());
    fs.mkdirSync(path.join(root, '.git'));
    fs.mkdirSync(path.join(root, '.claude'));
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), '- shared rule\n');
    fs.writeFileSync(path.join(root, '.claude', 'CLAUDE.md'), '- nested rule\n');
    fs.writeFileSync(path.join(root, 'CLAUDE.local.md'), '- my rule\n');
    const pkg = path.join(root, 'pkg');
    fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(pkg, 'CLAUDE.local.md'), '- package rule\n');
    expect(readProjectGuidance(pkg).map((f) => f.label)).toEqual([
      path.join('..', 'CLAUDE.md'), path.join('..', '.claude', 'CLAUDE.md'), path.join('..', 'CLAUDE.local.md'), 'CLAUDE.local.md',
    ]);
    const context = appendProjectContext('BASE', root);
    expect(context.prompt).toContain('<project-guidance source="CLAUDE.local.md">\n- my rule\n</project-guidance>');
    expect(context.prompt).toContain('CLAUDE.md and CLAUDE.local.md are written for Claude Code and apply to you all the same');
    // A copy, a symlink or an import of a file already read adds nothing.
    for (const write of [
      (dir: string) => fs.symlinkSync('CLAUDE.md', path.join(dir, 'CLAUDE.local.md')),
      (dir: string) => fs.writeFileSync(path.join(dir, 'CLAUDE.local.md'), '- shared rule\n'),
      (dir: string) => fs.writeFileSync(path.join(dir, 'CLAUDE.local.md'), '@CLAUDE.md\n'),
    ]) {
      const dir = tracked(tmpProject());
      fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '- shared rule\n');
      write(dir);
      expect(readProjectGuidance(dir).map((f) => f.label)).toEqual(['CLAUDE.md']);
    }
    // A long local file is cut to the per-file cap with a map of what was left out.
    const big = tracked(tmpProject());
    fs.writeFileSync(path.join(big, 'CLAUDE.local.md'), Array.from({ length: 300 }, (_, i) => `## L ${i}\n${'q'.repeat(150)}`).join('\n'));
    const local = block(appendProjectContext('BASE', big, { agentsMdCap: 8_000 }).prompt, 'project-guidance');
    expect(local.length).toBeLessThanOrEqual(8_000);
    expect(local).toContain('…[CLAUDE.local.md truncated in prompt');
  });

  test('a run whose CLI loads the Claude Code files gets CLAUDE.local.md only when it does not', () => {
    const dir = tracked(tmpProject());
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '- shared\n');
    fs.writeFileSync(path.join(dir, 'CLAUDE.local.md'), '- mine\n');
    // Codex loads AGENTS.md only, so it is given CLAUDE.local.md.
    expect(readProjectGuidance(dir, { loadedNatively: ['AGENTS.md'] }).map((f) => f.label)).toEqual(['CLAUDE.local.md']);
    expect(readProjectGuidance(dir, { loadedNatively: CLAUDE_CODE_GUIDANCE_FILES }).map((f) => f.label)).toEqual(['AGENTS.md']);
  });

  test('two large files share the budget and each stays within its share', () => {
    const dir = tracked(tmpProject());
    const big = (tag: string) => Array.from({ length: 300 }, (_, i) => `## ${tag} ${i}\n${'q'.repeat(150)}`).join('\n');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), big('A'));
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), big('C'));
    const prompt = appendProjectContext('BASE', dir, { agentsMdCap: 24_000, guidanceCap: 32_000 }).prompt;
    const agents = block(prompt, 'project-guidance');
    const claude = block(prompt.slice(prompt.indexOf('source="CLAUDE.md"') - 20), 'project-guidance');
    expect(agents.length).toBeLessThanOrEqual(16_000);
    expect(claude.length).toBeLessThanOrEqual(16_000);
    expect(agents).toContain('…[AGENTS.md truncated in prompt');
    expect(claude).toContain('…[CLAUDE.md truncated in prompt');
    expect(prompt.length).toBeLessThan(33_500);
  });
});
