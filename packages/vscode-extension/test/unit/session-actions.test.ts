/**
 * What a session offers: goal only on a top-level chat (on Claude Code or Codex,
 * its own /goal; never on Antigravity or Mistral Agents),
 * connection moves only off a CLI, model/effort only on one, resume only on a
 * workflow run that stopped short; and what a model change sends.
 */
import { goalMoves } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import type { SessionSnapshot } from '../../src/api/types';
import {
  agentSettingsChange,
  effortsFor,
  sessionActionItems,
  sessionIdOf,
} from '../../src/commands/session-actions';
import { goalStateLabel, isCodingProvider, sessionCapabilities, sessionFacts } from '../../src/session-capabilities';

function snap(overrides: Partial<SessionSnapshot> = {}, metadata: Record<string, unknown> = {}): SessionSnapshot {
  return { id: 's1', type: 'chat', status: 'idle', createdAt: '', updatedAt: '', title: 'Chat', metadata, ...overrides };
}

const commandsOf = (s: SessionSnapshot) => sessionActionItems(sessionFacts(s)).map((i) => i.command);

describe('sessionCapabilities', () => {
  it('a top-level chat on a model connection: goal, connection, directory, compact', () => {
    const caps = sessionCapabilities(sessionFacts(snap({}, { connectionId: 'c1', projectDirectory: '/w' })));
    expect(caps).toMatchObject({ goal: true, changeConnection: true, changeModel: false, workingDirectory: true, browseFiles: true, compact: true, resume: false });
  });

  it('a chat started by another session carries no goal', () => {
    expect(sessionCapabilities(sessionFacts(snap({}, { parentSessionId: 'p' }))).goal).toBe(false);
  });

  it('a Claude Code or Codex chat changes model and effort, not its connection, and its goal is the CLI\'s /goal', () => {
    const caps = sessionCapabilities(sessionFacts(snap({}, { externalProvider: 'codex' })));
    expect(caps).toMatchObject({ goal: true, changeConnection: false, changeModel: true, workingDirectory: false, compact: false });
    expect(sessionCapabilities(sessionFacts(snap({}, { externalProvider: 'claude-code', parentSessionId: 'p' }))).goal).toBe(false);
  });

  it.each(['antigravity', 'mistral-agents'])('a %s chat changes model and effort, and has no goal', (externalProvider) => {
    const facts = sessionFacts(snap({}, { externalProvider, projectDirectory: '/w' }));
    expect(sessionCapabilities(facts)).toMatchObject({ goal: false, changeConnection: false, changeModel: true, workingDirectory: false, compact: false, browseFiles: true });
    const commands = sessionActionItems(facts).map((i) => i.command);
    expect(commands).not.toContain('syndatis.session.goal');
    expect(commands).toContain('syndatis.session.changeModel');
    const model = sessionActionItems(facts).find((i) => i.command === 'syndatis.session.changeModel');
    expect(model?.description).toContain(externalProvider === 'antigravity' ? 'Antigravity' : 'Mistral Agents');
  });

  it('a workflow run is resumable unless it is going or completed', () => {
    expect(sessionCapabilities(sessionFacts(snap({ type: 'workflow', status: 'interrupted' }))).resume).toBe(true);
    expect(sessionCapabilities(sessionFacts(snap({ type: 'workflow', status: 'error' }))).resume).toBe(true);
    expect(sessionCapabilities(sessionFacts(snap({ type: 'workflow', status: 'running' }))).resume).toBe(false);
    expect(sessionCapabilities(sessionFacts(snap({ type: 'workflow', status: 'completed' }))).resume).toBe(false);
  });
});

describe('sessionActionItems', () => {
  it('lists only what the session offers, with the common actions last', () => {
    const native = commandsOf(snap({}, { projectDirectory: '/w' }));
    expect(native).toContain('syndatis.session.goal');
    expect(native).toContain('syndatis.session.changeConnection');
    expect(native).not.toContain('syndatis.session.changeModel');
    expect(native.slice(-1)).toEqual(['syndatis.deleteSession']);

    const workflow = commandsOf(snap({ type: 'workflow', status: 'interrupted' }));
    expect(workflow[0]).toBe('syndatis.session.resume');
    expect(workflow).not.toContain('syndatis.session.goal');
    expect(workflow).not.toContain('syndatis.openDeliverable');
  });

  it('offers rename and move on chats and workflow runs, a generated title on a chat only', () => {
    const chat = commandsOf(snap());
    for (const command of ['syndatis.renameSession', 'syndatis.generateSessionTitle', 'syndatis.session.move']) expect(chat).toContain(command);
    const workflow = commandsOf(snap({ type: 'workflow', status: 'completed' }));
    expect(workflow).toContain('syndatis.renameSession');
    expect(workflow).toContain('syndatis.session.move');
    expect(workflow).not.toContain('syndatis.generateSessionTitle');
    expect(workflow).toContain('syndatis.deleteSession');
  });

  it('describes the goal in force', () => {
    const facts = sessionFacts(snap({}, { goal: { text: 'Ship it', state: 'on' } }));
    const goal = sessionActionItems(facts).find((i) => i.command === 'syndatis.session.goal');
    expect(goal?.description).toBe('on: Ship it');
  });
});

describe('goals', () => {
  it('offers the moves the desktop goal panel does', () => {
    expect(goalMoves(null)).toEqual(['start']);
    expect(goalMoves({ state: 'on' })).toEqual(['edit', 'paused', 'realized', 'aborted', 'off']);
    expect(goalMoves({ state: 'paused' })).toEqual(['on', 'edit', 'aborted', 'off']);
    expect(goalMoves({ state: 'realized' })).toEqual(['on', 'off']);
  });

  it("offers a CLI chat only what its /goal can do", () => {
    expect(goalMoves({ state: 'on' }, 'claude-code')).toEqual(['edit', 'off']);
    expect(goalMoves({ state: 'on' }, 'codex')).toEqual(['edit', 'paused', 'realized', 'off']);
  });

  it('offers an agent with no goal no move at all', () => {
    for (const agent of ['antigravity', 'mistral-agents'] as const) {
      expect(goalMoves(null, agent)).toEqual([]);
      expect(goalMoves({ state: 'on' }, agent)).toEqual([]);
    }
  });

  it('tells a coding provider from any other', () => {
    expect(isCodingProvider('claude-code')).toBe(true);
    expect(isCodingProvider('codex')).toBe(true);
    expect(isCodingProvider('antigravity')).toBe(true);
    expect(isCodingProvider('mistral-agents')).toBe(true);
    expect(isCodingProvider('openai')).toBe(false);
    expect(isCodingProvider(undefined)).toBe(false);
  });

  it('reads a goal whose chat was stopped as on hold', () => {
    expect(goalStateLabel({ state: 'on', stoppedAt: '2026-11-16T10:00:00Z' })).toBe('on hold');
    expect(goalStateLabel({ state: 'paused' })).toBe('paused');
  });
});

describe('agentSettingsChange', () => {
  it('sends nothing when nothing changed', () => {
    expect(agentSettingsChange({ model: 'm', effort: 'high' }, { model: 'm', effort: 'high' })).toBeUndefined();
  });

  it('names the effort with every model change, null meaning the default', () => {
    expect(agentSettingsChange({ model: 'a', effort: 'high' }, { model: 'b', effort: undefined })).toEqual({ model: 'b', effort: null });
    expect(agentSettingsChange({ model: 'a' }, { model: '', effort: 'low' })).toEqual({ model: null, effort: 'low' });
  });

  it('sends the effort alone when only it changed', () => {
    expect(agentSettingsChange({ model: 'a', effort: 'low' }, { model: 'a', effort: 'xhigh' })).toEqual({ effort: 'xhigh' });
  });
});

describe('effortsFor', () => {
  const catalog = { models: [{ id: 'm1', name: 'M1', efforts: ['low', 'high'] }], efforts: ['low', 'medium', 'high'] };

  it('takes the model’s own efforts, else the catalog’s', () => {
    expect(effortsFor(catalog, 'm1')).toEqual(['low', 'high']);
    expect(effortsFor(catalog, 'other')).toEqual(['low', 'medium', 'high']);
    expect(effortsFor(null, 'm1')).toEqual([]);
  });
});

describe('sessionIdOf', () => {
  it('takes an id, a Sessions row, or nothing', () => {
    expect(sessionIdOf('s9')).toBe('s9');
    expect(sessionIdOf({ snapshot: { id: 's8' } })).toBe('s8');
    expect(sessionIdOf(undefined)).toBeUndefined();
  });
});
