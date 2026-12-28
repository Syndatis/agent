import type { ChatGoal } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import {
  goalPillLabel,
  headerFacts,
  todoPanelShown,
  wholeFromEvent,
} from '../../src/webview/session/session-header';

import { element, snapshot } from './todo-fixtures';

/** A goal as the stream carries it, with the counters the header does not read. */
function goal(text: string, state: ChatGoal['state'], extra: Partial<ChatGoal> = {}): ChatGoal {
  return { text, state, setAt: 't0', updatedAt: 't0', reminders: 0, idleReminders: 0, failedTurns: 0, ...extra };
}

describe('headerFacts', () => {
  it('shows the goal on a top-level chat this server runs, preferring the stream’s goal', () => {
    const meta = { goal: { text: 'old', state: 'paused' } };
    expect(headerFacts({ sessionType: 'chat', status: 'idle', goal: undefined }, meta)).toMatchObject({ showGoal: true, goal: { text: 'old' } });
    expect(headerFacts({ sessionType: 'chat', status: 'idle', goal: goal('new', 'on') }, meta).goal?.text).toBe('new');
    expect(headerFacts({ sessionType: 'chat', status: 'idle', goal: null }, meta).goal).toBeNull();
  });

  it('shows a CLI chat\'s goal (its own /goal) but not compact, and hides the goal on a child chat', () => {
    expect(headerFacts({ sessionType: 'chat', status: 'idle' }, { externalProvider: 'claude-code' })).toMatchObject({ showGoal: true, showCompact: false });
    expect(headerFacts({ sessionType: 'chat', status: 'idle' }, { externalProvider: 'codex', parentSessionId: 'p' }).showGoal).toBe(false);
    expect(headerFacts({ sessionType: 'chat', status: 'idle' }, { parentSessionId: 'p' }).showGoal).toBe(false);
    expect(headerFacts({ sessionType: 'chat', status: 'idle' }, { externalProvider: 'mistral-agents' })).toMatchObject({ showGoal: true, showCompact: false });
    // Antigravity has no goal: the pill is not shown, even for a top-level chat.
    expect(headerFacts({ sessionType: 'chat', status: 'idle' }, { externalProvider: 'antigravity' })).toMatchObject({ showGoal: false, showCompact: false });
  });

  it('offers Resume on a workflow run that stopped short of completing', () => {
    expect(headerFacts({ sessionType: 'workflow', status: 'interrupted' }, {}).showResume).toBe(true);
    expect(headerFacts({ sessionType: 'workflow', status: 'running' }, {}).showResume).toBe(false);
    expect(headerFacts({ sessionType: 'workflow', status: 'completed' }, {}).showResume).toBe(false);
  });
});

describe('goalPillLabel', () => {
  it('reads the state, with on hold for a stopped chat', () => {
    expect(goalPillLabel(null)).toBe('Set goal');
    expect(goalPillLabel(goal('t', 'on'))).toBe('Goal · on');
    expect(goalPillLabel(goal('t', 'on', { stoppedAt: 'x' }))).toBe('Goal · on hold');
  });
});

describe('todoPanelShown', () => {
  const withElements = { snapshot: snapshot([element('a')]), scopes: [], selected: 'session' as const, loading: false, unavailable: false };
  const empty = { ...withElements, snapshot: snapshot([]) };

  it('auto: shown once the session’s list has an element, never as an overlay on a narrow pane', () => {
    expect(todoPanelShown('auto', withElements, false)).toBe(true);
    expect(todoPanelShown('auto', empty, false)).toBe(false);
    expect(todoPanelShown('auto', withElements, true)).toBe(false);
  });

  it('an explicit choice wins', () => {
    expect(todoPanelShown('open', empty, true)).toBe(true);
    expect(todoPanelShown('hidden', withElements, false)).toBe(false);
  });
});

describe('wholeFromEvent', () => {
  it('reads a call’s arguments, or a result', () => {
    expect(wholeFromEvent({ type: 'subagent_tool_call', data: { arguments: { path: '/x' } } })).toEqual({ args: { path: '/x' } });
    expect(wholeFromEvent({ type: 'tool_result', data: { result: 'long text' } })).toEqual({ result: 'long text' });
  });
});
