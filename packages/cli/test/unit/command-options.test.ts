import { Command } from 'commander';
import { describe, expect, it } from 'vitest';

import { createArtifactsCommand } from '../../src/commands/artifacts';
import { createConnectionsCommand } from '../../src/commands/connections';
import { createDashboardCommand } from '../../src/commands/dashboard';
import { createDeliverablesCommand } from '../../src/commands/deliverables';
import { createDiskCommand } from '../../src/commands/disk';
import { createMcpCommand } from '../../src/commands/mcp';
import { createPersonasCommand } from '../../src/commands/personas';
import { createProjectsCommand } from '../../src/commands/projects';
import { createServerCommand } from '../../src/commands/server';
import { createSessionCommand } from '../../src/commands/session';
import { createTodoCommand } from '../../src/commands/todo';

const STOP = new Error('stopped before the action');

/** Every command at any depth that takes --server, with the words that reach it. */
function serverCommands(command: Command, path: string[] = []): Array<{ path: string[]; command: Command }> {
  const here = [...path, command.name()];
  const own = command.options.some((option) => option.long === '--server') ? [{ path: here, command }] : [];
  return [...own, ...command.commands.flatMap((sub) => serverCommands(sub, here))];
}

describe('server options', () => {
  const factories = [
    createArtifactsCommand, createConnectionsCommand, createDashboardCommand, createDeliverablesCommand,
    createDiskCommand, createMcpCommand, createPersonasCommand, createProjectsCommand, createServerCommand,
    createSessionCommand, createTodoCommand,
  ];

  it('reach the command they are given to, at every depth', () => {
    const checked: string[] = [];
    for (const factory of factories) {
      for (const { path } of serverCommands(factory())) {
        // A fresh tree per parse: Commander keeps parsed values on the commands.
        const program = new Command().name('syndatis-cli').enablePositionalOptions().exitOverride();
        program.addCommand(factory());
        let reached: { name: string; opts: Record<string, unknown> } | undefined;
        program.hook('preAction', (_root, action) => {
          reached = { name: action.name(), opts: action.opts() };
          throw STOP;
        });
        let target: Command = program;
        for (const word of path) target = target.commands.find((c) => c.name() === word)!;
        const args = target.registeredArguments.filter((a) => a.required).map(() => 'x');
        const keyFlag = target.options.some((o) => o.long === '--server-api-key') ? '--server-api-key' : '--api-key';
        expect(() =>
          program.parse([...path, ...args, '--server', 'http://elsewhere:4040', keyFlag, 'k', '--no-start'], { from: 'user' }),
        ).toThrow(STOP);
        expect(reached?.name, path.join(' ')).toBe(path[path.length - 1]);
        expect(reached?.opts, path.join(' ')).toMatchObject({ server: 'http://elsewhere:4040', start: false });
        checked.push(path.join(' '));
      }
    }
    expect(checked).toEqual(expect.arrayContaining(['dashboard pause', 'dashboard', 'disk cleanup', 'disk config', 'session attach']));
  });
});
