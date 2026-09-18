import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Where the create actions are contributed, asserted against the manifest.
 *
 * Both existed and neither could be found. "New Project" was fifth in a
 * seven-icon title bar, which a narrow sidebar collapses into an overflow
 * menu; "New Task" was an `inline` action, and inline actions appear only on
 * hover and NEVER in the right-click menu, which is where people look for
 * "new". A command nobody can reach is the same as a command nobody wrote.
 */
const manifest = JSON.parse(
  readFileSync(join(__dirname, '../../package.json'), 'utf8'),
) as {
  contributes: {
    commands: Array<{ command: string; title: string; icon?: string }>;
    menus: Record<string, Array<{ command: string; when?: string; group?: string }>>;
  };
};

const menus = manifest.contributes.menus;
const entriesFor = (menu: string, command: string) =>
  (menus[menu] ?? []).filter((e) => e.command === command);

describe('creating a project', () => {
  it('sits among the first icons of the sessions title bar, not in the overflow', () => {
    const [entry] = entriesFor('view/title', 'syndatis.project.create');
    expect(entry?.when).toContain('syndatis.sessions');
    const order = Number(/navigation@(\d+)/.exec(entry?.group ?? '')?.[1] ?? 99);
    expect(order).toBeLessThanOrEqual(2);
  });

  it('is also on the right-click menu of a project or task row', () => {
    const [entry] = entriesFor('view/item/context', 'syndatis.project.create');
    expect(entry?.when).toMatch(/project\|task|\(project\|task\)/);
    expect(entry?.group).not.toMatch(/^inline/);
  });

  it('is reachable from the command palette', () => {
    const hidden = (menus.commandPalette ?? []).find(
      (e) => e.command === 'syndatis.project.create' && e.when === 'false',
    );
    expect(hidden).toBeUndefined();
  });
});

describe('creating a task', () => {
  it('is on the right-click menu of a project row, not only on hover', () => {
    const contextual = entriesFor('view/item/context', 'syndatis.task.create').filter(
      (e) => !e.group?.startsWith('inline'),
    );
    expect(contextual.some((e) => /\^project/.test(e.when ?? ''))).toBe(true);
  });

  it('is offered on a task row too, so a sibling can be added where you are', () => {
    const contextual = entriesFor('view/item/context', 'syndatis.task.create').filter(
      (e) => !e.group?.startsWith('inline'),
    );
    expect(contextual.some((e) => /\^task/.test(e.when ?? ''))).toBe(true);
  });

  it('is reachable from the command palette, where it asks which project', () => {
    const hidden = (menus.commandPalette ?? []).find(
      (e) => e.command === 'syndatis.task.create' && e.when === 'false',
    );
    expect(hidden).toBeUndefined();
  });

  it('keeps its hover icon as well', () => {
    expect(entriesFor('view/item/context', 'syndatis.task.create').some((e) => e.group?.startsWith('inline'))).toBe(true);
  });
});

describe('every contributed command', () => {
  it('that appears in a title bar or inline carries an icon, or it renders as nothing', () => {
    const needsIcon = new Set<string>();
    for (const entry of menus['view/title'] ?? []) needsIcon.add(entry.command);
    for (const entry of menus['view/item/context'] ?? []) {
      if (entry.group?.startsWith('inline')) needsIcon.add(entry.command);
    }
    const missing = manifest.contributes.commands
      .filter((c) => needsIcon.has(c.command) && !c.icon)
      .map((c) => c.command);
    expect(missing).toEqual([]);
  });
});

describe('icons that sit next to each other', () => {
  const iconOf = new Map(manifest.contributes.commands.map((c) => [c.command, c.icon]));

  /** Group menu entries by the place they are drawn in. */
  function byPlace(menu: string, place: (e: { when?: string }) => string | undefined) {
    const groups = new Map<string, Array<{ command: string; icon?: string }>>();
    for (const entry of menus[menu] ?? []) {
      const key = place(entry);
      if (!key) continue;
      const list = groups.get(key) ?? [];
      list.push({ command: entry.command, icon: iconOf.get(entry.command) });
      groups.set(key, list);
    }
    return groups;
  }

  /**
   * Two commands in one title bar drew the same glyph — "Show Session" and
   * "New Chat" were both a speech bubble, side by side. A shared icon is fine
   * across views (every delete is a bin); in one row it is a coin toss.
   */
  it('no title bar repeats an icon', () => {
    for (const [view, entries] of byPlace('view/title', (e) => e.when?.split('==').pop()?.trim())) {
      const icons = entries.map((e) => e.icon).filter((i): i is string => !!i);
      expect(new Set(icons).size, `${view}: ${icons.join(' ')}`).toBe(icons.length);
    }
  });

  it('no row repeats an icon among its hover actions', () => {
    const inline = new Map<string, string[]>();
    for (const entry of menus['view/item/context'] ?? []) {
      if (!entry.group?.startsWith('inline')) continue;
      const icon = iconOf.get(entry.command);
      if (!icon) continue;
      inline.set(entry.when ?? '', [...(inline.get(entry.when ?? '') ?? []), icon]);
    }
    for (const [when, icons] of inline) {
      expect(new Set(icons).size, `${when}: ${icons.join(' ')}`).toBe(icons.length);
    }
  });
});
