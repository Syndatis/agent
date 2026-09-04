import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, test } from 'vitest';

import { AgentHandlerLoader } from '../../../src/core/AgentHandlerLoader.js';

const temporaryDirs: string[] = [];
const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.resolve(here, '../../fixtures/ConfigurableAgentHandler.mjs');

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('AgentHandlerLoader', () => {
  test('uses configured IDs so one handler class can be registered more than once', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handler-loader-'));
    temporaryDirs.push(dir);
    const configPath = path.join(dir, 'handlers.json');
    fs.writeFileSync(configPath, JSON.stringify({
      handlers: [
        { agentId: 'first', path: fixture, config: {} },
        { agentId: 'second', path: fixture, config: {} },
      ],
    }));

    const loader = new AgentHandlerLoader();
    await loader.loadHandlers(configPath);

    expect(loader.getHandler('first')?.agentId).toBe('first');
    expect(loader.getHandler('second')?.agentId).toBe('second');
    expect(loader.getHandler('class-default')).toBeUndefined();
    expect(loader.listAvailableAgents().map((agent) => agent.agentId)).toEqual(['first', 'second']);
  });

  test('skips an invalid configured ID', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handler-loader-'));
    temporaryDirs.push(dir);
    const configPath = path.join(dir, 'handlers.json');
    fs.writeFileSync(configPath, JSON.stringify({
      handlers: [{ agentId: '../escape', path: fixture, config: {} }],
    }));

    const loader = new AgentHandlerLoader();
    await loader.loadHandlers(configPath);

    expect(loader.listAvailableAgents()).toEqual([]);
  });
});
