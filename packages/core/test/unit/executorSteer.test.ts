/**
 * A message the user sends into a running turn (steer) goes out appended to
 * the next tool result, so the model reads it before its next step. A tool
 * that ends the turn does not carry it: the model makes no further call in
 * that turn, so the session sends it as the next prompt instead.
 */
import { describe, expect, it, vi } from 'vitest';

import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import type { Response } from '../../src/classes/LLMExecutor';

class TestExecutor extends BaseLLMExecutor {
  async execute(): Promise<Response> { return { content: '' }; }
}

function executor() {
  const e = new TestExecutor();
  e.addTool({ name: 'fs_read', description: '', parameters: [], executor: async () => 'FILE' });
  e.addTool({ name: 'finish', description: '', parameters: [], endsTurn: true, executor: async () => 'DONE' });
  e.addTool({ name: 'shot', description: '', parameters: [], executor: async () => ({ content: 'PIC', images: [{ data: 'x', mimeType: 'image/png' }] }) });
  return e;
}

describe('steering a running turn', () => {
  it('appends the message to the next tool result, once, and says which messages went out', async () => {
    const e = executor();
    const delivered = vi.fn();
    e.onSteerDelivered = delivered;
    e.steer({ id: 'q1', text: 'Use the staging database instead.' });
    const first = await e.executeTool({ name: 'fs_read', arguments: { path: 'a' } });
    expect(first).toContain('FILE');
    expect(first).toContain('<urgent-user-message>');
    expect(first).toContain('The user sent this message while you were working');
    expect(first).toContain('Use the staging database instead.');
    expect(delivered).toHaveBeenCalledWith(['q1'], 'fs_read');
    const second = await e.executeTool({ name: 'fs_read', arguments: { path: 'b' } });
    expect(second).toBe('FILE');
    expect(e.takePendingSteers()).toEqual([]);
  });

  it('names a reflection chat as the sender, and rides a structured result too', async () => {
    const e = executor();
    e.steer({ id: 'q2', text: 'Stop and re-read the spec.', from: 'reflection' });
    const result = await e.executeTool({ name: 'shot', arguments: {} });
    expect(typeof result).toBe('object');
    const content = (result as { content: string }).content;
    expect(content).toContain('A reflection chat the user opened on this conversation sent this note');
    expect(content).toContain('Stop and re-read the spec.');
  });

  it('names the sending session in the steered text and never says the user wrote it', async () => {
    const e = executor();
    e.steer({ id: 'q1', text: 'The parser fix is in tools/parser.c:88.', from: 'session', fromSessionId: 'sess-abc' });
    const result = await e.executeTool({ name: 'fs_read', arguments: { path: 'a' } });
    expect(result).toContain('sess-abc');
    expect(result).toContain('session_send_message');
    expect(result).not.toContain('The user sent this message');
  });

  it('is left for the next prompt when the tool ends the turn', async () => {
    const e = executor();
    e.steer({ id: 'q3', text: 'Also update the docs.' });
    expect(await e.executeTool({ name: 'finish', arguments: {} })).toBe('DONE');
    expect(e.takePendingSteers()).toEqual([{ id: 'q3', text: 'Also update the docs.' }]);
  });
});

describe('a steer during a nested turn', () => {
  it('waits for the outer turn: a workflow on the same executor does not read it', async () => {
    const e = executor();
    // A nested turn, as a workflow state running inside a tool call is.
    (e as unknown as { turnStarts: number[] }).turnStarts.push(0, 5);
    e.steer({ id: 'q4', text: 'For the chat, not the workflow.' });
    expect(await e.executeTool({ name: 'fs_read', arguments: {} })).toBe('FILE');
    (e as unknown as { turnStarts: number[] }).turnStarts.pop();
    expect(await e.executeTool({ name: 'fs_read', arguments: { again: 1 } })).toContain('For the chat, not the workflow.');
  });
});
