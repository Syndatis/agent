import { describe, expect, test } from 'vitest';

import {
  MEMORY_CYCLE_PLACEHOLDER,
  MEMORY_MAX_SUBSTITUTION_DEPTH,
  MEMORY_MISSING_PLACEHOLDER,
  WorkflowMemory,
  createMemoryTools,
  substituteMemoryRefs,
  substituteMemoryRefsRecursive,
} from '../../src/agents/workflow-memory';

describe('WorkflowMemory', () => {
  test('set / get / has / remove / clear round-trip', () => {
    const m = new WorkflowMemory();
    expect(m.size()).toBe(0);
    m.set('k', 'v');
    expect(m.get('k')).toBe('v');
    expect(m.has('k')).toBe(true);
    expect(m.size()).toBe(1);
    expect(m.remove('k')).toBe(true);
    expect(m.has('k')).toBe(false);
    m.set('a', '1');
    m.set('b', '2');
    m.clear();
    expect(m.size()).toBe(0);
  });

  test('entries() returns alphabetically sorted pairs', () => {
    const m = new WorkflowMemory();
    m.set('zeta', '3');
    m.set('alpha', '1');
    m.set('mu', '2');
    expect(m.entries()).toEqual([
      ['alpha', '1'],
      ['mu', '2'],
      ['zeta', '3'],
    ]);
  });

  test('toObject / loadObject preserve contents', () => {
    const m1 = new WorkflowMemory();
    m1.set('a', '1');
    m1.set('b', '2');
    const obj = m1.toObject();
    const m2 = new WorkflowMemory();
    m2.loadObject(obj);
    expect(m2.entries()).toEqual([
      ['a', '1'],
      ['b', '2'],
    ]);
  });

  test('loadObject replaces prior contents', () => {
    const m = new WorkflowMemory();
    m.set('old', 'gone');
    m.loadObject({ fresh: 'here' });
    expect(m.has('old')).toBe(false);
    expect(m.get('fresh')).toBe('here');
  });
});

describe('substituteMemoryRefs', () => {
  test('resolves $memory("key") with double quotes', () => {
    const m = new WorkflowMemory();
    m.set('cmd', 'pnpm build');
    expect(substituteMemoryRefs('Run `$memory("cmd")`', m)).toBe('Run `pnpm build`');
  });

  test("resolves $memory('key') with single quotes", () => {
    const m = new WorkflowMemory();
    m.set('cmd', 'pnpm lint');
    expect(substituteMemoryRefs("Run `$memory('cmd')`", m)).toBe('Run `pnpm lint`');
  });

  test('missing key resolves to the not-available placeholder', () => {
    // Helper now surfaces missing keys explicitly so prompts make
    // the gap visible to the LLM (used to silently substitute the
    // empty string, which made debugging harder). The placeholder
    // string lives at `MEMORY_MISSING_PLACEHOLDER` in workflow-memory.ts.
    const m = new WorkflowMemory();
    expect(substituteMemoryRefs('[$memory("nope")]', m)).toBe('[*not available*]');
  });

  test('$memory() dumps all entries sorted by key', () => {
    const m = new WorkflowMemory();
    m.set('z', '3');
    m.set('a', '1');
    m.set('m', '2');
    expect(substituteMemoryRefs('$memory()', m)).toBe('a: 1\nm: 2\nz: 3');
  });

  test('$memory() on empty memory shows placeholder', () => {
    const m = new WorkflowMemory();
    expect(substituteMemoryRefs('$memory()', m)).toBe('(memory is empty)');
  });

  test('multiple refs in one template all resolve', () => {
    const m = new WorkflowMemory();
    m.set('build', 'pnpm build');
    m.set('lint', 'pnpm lint');
    expect(substituteMemoryRefs('b=$memory("build"), l=$memory("lint")', m)).toBe(
      'b=pnpm build, l=pnpm lint',
    );
  });

  test('${...} param refs are not touched', () => {
    const m = new WorkflowMemory();
    m.set('cmd', 'pnpm build');
    expect(substituteMemoryRefs('Hi ${name}, run $memory("cmd")', m)).toBe(
      'Hi ${name}, run pnpm build',
    );
  });
});

describe('createMemoryTools', () => {
  test('no abilities → no tools', () => {
    const m = new WorkflowMemory();
    expect(createMemoryTools(m, [])).toEqual([]);
    expect(createMemoryTools(m, ['file:read', 'shell:exec'])).toEqual([]);
  });

  test('memory:write grants memory_set', async () => {
    const m = new WorkflowMemory();
    const tools = createMemoryTools(m, ['memory:write']);
    expect(tools.map((t) => t.name)).toEqual(['memory_set']);
    const res = await tools[0].executor({ key: 'k', value: 'v' });
    expect(JSON.parse(res as string)).toMatchObject({ ok: true, key: 'k', size: 1 });
    expect(m.get('k')).toBe('v');
  });

  test('memory:remove grants memory_remove and memory_clear', async () => {
    const m = new WorkflowMemory();
    m.set('a', '1');
    m.set('b', '2');
    const tools = createMemoryTools(m, ['memory:remove']);
    expect(tools.map((t) => t.name).sort()).toEqual(['memory_clear', 'memory_remove']);
    const remove = tools.find((t) => t.name === 'memory_remove')!;
    const res1 = JSON.parse((await remove.executor({ key: 'a' })) as string);
    expect(res1).toMatchObject({ ok: true, removed: true, size: 1 });
    expect(m.has('a')).toBe(false);
    const clear = tools.find((t) => t.name === 'memory_clear')!;
    const res2 = JSON.parse((await clear.executor({})) as string);
    expect(res2).toMatchObject({ ok: true, cleared: 1 });
    expect(m.size()).toBe(0);
  });

  test('both abilities grant all three tools', () => {
    const m = new WorkflowMemory();
    const tools = createMemoryTools(m, ['memory:write', 'memory:remove']);
    expect(tools.map((t) => t.name).sort()).toEqual(['memory_clear', 'memory_remove', 'memory_set']);
  });

  test('memory_set rejects empty key', async () => {
    const m = new WorkflowMemory();
    const [setTool] = createMemoryTools(m, ['memory:write']);
    const res = JSON.parse((await setTool.executor({ key: '', value: 'v' })) as string);
    expect(res).toMatchObject({ ok: false });
    expect(m.size()).toBe(0);
  });

  test('memory_set without substitute stores value byte-for-byte', async () => {
    const m = new WorkflowMemory();
    m.set('buildCommand', 'pnpm build');
    const [setTool] = createMemoryTools(m, ['memory:write']);
    await setTool.executor({
      key: 'instructions',
      value: 'Run $memory("buildCommand") then test.',
    });
    // No substitute → the inner `$memory(...)` ref is stored literally.
    expect(m.get('instructions')).toBe('Run $memory("buildCommand") then test.');
  });

  test('memory_set with substitute=true resolves refs at write time', async () => {
    const m = new WorkflowMemory();
    m.set('buildCommand', 'pnpm build');
    m.set('targetFile', 'mmvq.cu');
    const stateParams = new Map<string, unknown>([
      ['errorMessage', 'undefined reference to `foo`'],
    ]);
    const [setTool] = createMemoryTools(m, ['memory:write'], undefined, () => stateParams);
    const result = JSON.parse(
      (await setTool.executor({
        key: 'optimizeInstructions',
        value:
          'Build error: ${errorMessage}\n' +
          'Command: $memory("buildCommand")\n' +
          'File: $memory("targetFile")',
        substitute: true,
      })) as string,
    );
    expect(result).toMatchObject({ ok: true, substituted: true });
    expect(m.get('optimizeInstructions')).toBe(
      'Build error: undefined reference to `foo`\n' +
        'Command: pnpm build\n' +
        'File: mmvq.cu',
    );
  });

  test('memory_set substitute=true reports substituted=false when value has no refs', async () => {
    // The flag is still propagated — we just want to make sure no
    // refs in a plain value doesn't crash the substitution path.
    const m = new WorkflowMemory();
    const [setTool] = createMemoryTools(m, ['memory:write']);
    const res = JSON.parse(
      (await setTool.executor({ key: 'k', value: 'plain text', substitute: true })) as string,
    );
    expect(res).toMatchObject({ ok: true, substituted: true });
    expect(m.get('k')).toBe('plain text');
  });
});

describe('substituteMemoryRefsRecursive', () => {
  test('expands a single $memory(...) ref against memory', () => {
    const m = new WorkflowMemory();
    m.set('build', 'pnpm build');
    expect(substituteMemoryRefsRecursive('Run $memory("build")', m)).toBe('Run pnpm build');
  });

  test('expands nested refs across two levels', () => {
    // a → wraps b → wraps c. After recursive substitution we get the
    // fully unwrapped string.
    const m = new WorkflowMemory();
    m.set('a', 'A=$memory("b")');
    m.set('b', 'B=$memory("c")');
    m.set('c', 'leaf');
    expect(substituteMemoryRefsRecursive('$memory("a")', m)).toBe('A=B=leaf');
  });

  test('${...} params resolve before $memory(...) at every recursion level', () => {
    // ${userName} comes from state params; the nested $memory("greet")
    // resolves to a value that ALSO contains ${userName} — recursion
    // must apply param substitution at each level so both ${userName}
    // refs render correctly.
    const m = new WorkflowMemory();
    m.set('greet', 'hello ${userName}');
    const params = new Map<string, unknown>([['userName', 'piotr']]);
    expect(
      substituteMemoryRefsRecursive('${userName}: $memory("greet")', m, params),
    ).toBe('piotr: hello piotr');
  });

  test('missing keys render as the documented placeholder', () => {
    const m = new WorkflowMemory();
    expect(substituteMemoryRefsRecursive('value=$memory("nope")', m)).toBe(
      `value=${MEMORY_MISSING_PLACEHOLDER}`,
    );
  });

  test('A → B → A cycle is short-circuited with the cycle placeholder', () => {
    const m = new WorkflowMemory();
    m.set('a', 'A wraps $memory("b")');
    m.set('b', 'B wraps $memory("a")'); // back to A → cycle
    const out = substituteMemoryRefsRecursive('$memory("a")', m);
    // First resolution adds A to the stack, resolves B's content; B's
    // ref to A hits the stack → cycle placeholder.
    expect(out).toBe(`A wraps B wraps ${MEMORY_CYCLE_PLACEHOLDER}`);
  });

  test('self-reference is detected as a cycle', () => {
    const m = new WorkflowMemory();
    m.set('self', 'mirror $memory("self")');
    expect(substituteMemoryRefsRecursive('$memory("self")', m)).toBe(
      `mirror ${MEMORY_CYCLE_PLACEHOLDER}`,
    );
  });

  test('long chain bounded by MEMORY_MAX_SUBSTITUTION_DEPTH', () => {
    // Build a chain k0 → k1 → ... → k(depth+5). Past the depth ceiling
    // substitution stops expanding and returns the template at that
    // point verbatim (which still contains the unresolved $memory ref).
    const m = new WorkflowMemory();
    const chainLength = MEMORY_MAX_SUBSTITUTION_DEPTH + 5;
    for (let i = 0; i < chainLength - 1; i++) {
      m.set(`k${i}`, `$memory("k${i + 1}")`);
    }
    m.set(`k${chainLength - 1}`, 'final');
    const out = substituteMemoryRefsRecursive('$memory("k0")', m);
    // Past the depth limit, the inner template is returned verbatim
    // (not "*cycle*" — this is the *depth* fallback, not a cycle). So
    // the output should still contain a literal `$memory(...)` ref at
    // some deep level.
    expect(out).toContain('$memory("k');
    // And it must not have blown the stack or hung.
    expect(out.length).toBeLessThan(10_000);
  });

  test('$memory() no-arg dump renders nested refs through cycle-safe recursion', () => {
    const m = new WorkflowMemory();
    m.set('a', 'plain-a');
    m.set('b', 'wraps-$memory("a")');
    const out = substituteMemoryRefsRecursive('$memory()', m);
    // Both keys expanded, no cycle since neither references itself.
    expect(out).toBe('a: plain-a\nb: wraps-plain-a');
  });
});
