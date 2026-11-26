import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { FileService } from '../../src/services/FileService';
import { SystemPromptGeneratorService } from '../../src/services/SystemPromptGeneratorService';
import { WorkflowService } from '../../src/services/WorkflowService';
import type { StateGraphConfig } from '../../src/types/state-machine';

const workflow = (name = 'demo'): StateGraphConfig => ({
  name,
  description: '',
  version: '1.0.0',
  initialState: 'work',
  states: [
    {
      type: 'SimpleTask',
      name: 'work',
      description: '',
      prompt: 'Do the work.',
      abilities: [],
      transitions: [{ name: 'done', target: 'end' }],
    } as never,
    { type: 'End', name: 'end', description: '' } as never,
  ],
});

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'synagent-workflows-'));
  vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(home);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('the workflow registry', () => {
  test('one bad file does not hide the others', async () => {
    await WorkflowService.saveWorkflow('good', workflow());
    const dir = WorkflowService.getWorkflowsDir();
    fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json');
    fs.writeFileSync(path.join(dir, '_bad-stem.json'), JSON.stringify(workflow('other')));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const list = await WorkflowService.listWorkflows();
    expect(list.map((w) => w.id)).toEqual(['good']);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test('nothing is copied in from the working directory', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'synagent-cwd-'));
    try {
      fs.mkdirSync(path.join(cwd, 'workflows'));
      fs.writeFileSync(path.join(cwd, 'workflows', 'export.json'), JSON.stringify({ name: 'n8n export', nodes: [] }));
      vi.spyOn(process, 'cwd').mockReturnValue(cwd);
      expect(await WorkflowService.listWorkflowIds()).toEqual([]);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('a deleted workflow stays deleted', async () => {
    await WorkflowService.saveWorkflow('mine', workflow());
    expect(await WorkflowService.deleteWorkflow('mine')).toBe(true);
    expect(await WorkflowService.listWorkflowIds()).toEqual([]);
  });

  test('a name with no ASCII letter gets an id the registry accepts', async () => {
    const id = WorkflowService.generateId('Рабочий процесс');
    expect(id).toMatch(/^workflow-[0-9a-f]{6}$/);
    const imported = await WorkflowService.importWorkflow(JSON.stringify(workflow('日本語')));
    expect(imported.id).toMatch(/^workflow-[0-9a-f]{6}$/);
    expect(await WorkflowService.getWorkflow(imported.id)).toEqual(workflow('日本語'));
  });

  test.skipIf(process.platform === 'win32')('a saved workflow is a private file, replaced whole', async () => {
    await WorkflowService.saveWorkflow('mine', workflow());
    await WorkflowService.saveWorkflow('mine', workflow('renamed'));
    const file = WorkflowService.getWorkflowFilePath('mine');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).name).toBe('renamed');
    expect(fs.readdirSync(WorkflowService.getWorkflowsDir())).toEqual(['mine.json']);
  });
});

describe('WorkflowService.validate', () => {
  test('names an edge to a state that does not exist', () => {
    const config = workflow();
    (config.states[0] as { transitions: Array<{ name: string; target: string }> }).transitions[0].target = 'ned';
    const { isValid, issues } = WorkflowService.validate(config);
    expect(isValid).toBe(false);
    expect(issues).toContain("State 'work' has a transition edge to 'ned', which is not a state in this workflow.");
  });

  test('checks each state type\'s fields, on the definition as written when one is given', () => {
    const config = workflow();
    (config.states[0] as { prompt?: string }).prompt = '';
    expect(WorkflowService.validate(config).issues.join('\n')).toMatch(/State 'work' \(SimpleTask\) has no "prompt"/);

    const written = workflow();
    const foreach = { type: 'Foreach', name: 'loop', description: '', iteratorParam: 'x', repeatTransition: 'work', finishTransition: 'end' };
    written.states.push(foreach as never);
    const normalised = workflow();
    normalised.states.push({ ...foreach, collectionProvider: { type: 'expression', expression: '[]' } } as never);
    expect(WorkflowService.validate(normalised).issues.join('\n')).not.toMatch(/collectionProvider/);
    expect(WorkflowService.validate(normalised, { asWritten: written }).issues.join('\n')).toMatch(
      /State 'loop' \(Foreach\) has no "collectionProvider"/,
    );
  });

  test('every shipped workflow passes', () => {
    const dir = path.join(__dirname, '../../workflows');
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      const config = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8')) as StateGraphConfig;
      const issues = WorkflowService.validate(config).issues.filter((i) => !/at least one End state/.test(i));
      expect({ file, issues }).toEqual({ file, issues: [] });
    }
  });
});

describe('SystemPromptGeneratorService keeps the prompt as the model wrote it', () => {
  test('only an outer fence is removed; inner code, wording and length are kept', () => {
    const body = `# Reviewer\n\nCheck the code.\n\n\`\`\`bash\nnpm test\n\`\`\`\n\n- one\n- two\n${'x'.repeat(9000)}`;
    expect(SystemPromptGeneratorService.extractSystemPromptFromResponse(body)).toBe(body);
    expect(SystemPromptGeneratorService.extractSystemPromptFromResponse('```markdown\n# Reviewer\nCheck it.\n```')).toBe(
      '# Reviewer\nCheck it.',
    );
    expect(SystemPromptGeneratorService.optimizePromptForGeneration(`${body}\n\n\n\nend`)).toBe(`${body}\n\nend`);
  });

  test('a query with $ patterns is put in verbatim', () => {
    const prompt = SystemPromptGeneratorService.buildPromptFromQuery("kill $$ ; echo $' and $&", '{{USER_QUERY}} tool');
    expect(prompt).toContain("kill $$ ; echo $' and $&");
    expect(prompt).toContain('{{USER_QUERY}} tool');
  });
});
