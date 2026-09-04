import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { describe, expect, test } from 'vitest';

import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory.js';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import type { Response } from '../../src/classes/LLMExecutor.js';
import type { StateGraphConfig } from '../../src/types/state-machine.js';

const workflowsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../workflows');
const workflowFiles = fs.readdirSync(workflowsDir).filter((file) => file.endsWith('.json')).sort();

class NoopExecutor extends BaseLLMExecutor {
  async execute(): Promise<Response> {
    return { content: '' };
  }
}

describe('every shipped core workflow', () => {
  test('the directory is not accidentally empty', () => {
    expect(workflowFiles.length).toBeGreaterThan(0);
  });

  test.each(workflowFiles)('%s parses and constructs through the real factory', (file) => {
    const config = JSON.parse(fs.readFileSync(path.join(workflowsDir, file), 'utf8')) as StateGraphConfig;
    const agent = new StateBasedAgentFactory().createAgent(config, {
      executor: new NoopExecutor(),
    });

    expect(config.name, `${file} must declare a name`).toBeTruthy();
    expect(config.initialState, `${file} must declare an initialState`).toBeTruthy();
    expect(agent.getCurrentState()).toBe(config.initialState);
  });
});
