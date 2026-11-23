import type { Message } from '../../src/classes/LLMExecutor';
import { editedFiles, recoveryPrompt, resumePoint } from '../../src/lib/turn-recovery';

const prompt: Message = { role: 'user', content: 'Fix the bug.' };
const call = (id: string, name: string, args: Record<string, unknown>): Message =>
  ({ role: 'assistant', content: '', tool_calls: [{ id, name, arguments: args }] });
const result = (id: string, content: string): Message => ({ role: 'tool', tool_call_id: id, content });

describe('turn recovery', () => {
  it('resumes after the last tool round whose calls were all answered', () => {
    const messages: Message[] = [
      { role: 'user', content: 'earlier turn' },
      { role: 'assistant', content: 'earlier answer' },
      prompt,
      call('a', 'fs_read', { path: 'x.ts' }),
      result('a', 'contents'),
      { role: 'assistant', content: '', tool_calls: [
        { id: 'b', name: 'fs_read', arguments: { path: 'y.ts' } },
        { id: 'c', name: 'fs_read', arguments: { path: 'z.ts' } },
      ] },
      result('b', 'y'),
    ];
    expect(resumePoint(messages, 2)).toBe(5);
  });

  it('starts over when the turn has no answered round', () => {
    expect(resumePoint([prompt, { role: 'assistant', content: '' }], 0)).toBe(0);
    expect(resumePoint([prompt, call('a', 'fs_read', {})], 0)).toBe(0);
  });

  it('never looks before the turn it was given', () => {
    const messages: Message[] = [call('old', 'fs_read', {}), result('old', 'r'), prompt];
    expect(resumePoint(messages, 2)).toBe(2);
  });

  it('can resume after a compaction summary written during the turn', () => {
    const messages: Message[] = [
      prompt,
      { role: 'user', content: '[Compacted conversation history — LLM-generated summary of 12 prior message(s)]\nRead a.ts.' },
      call('a', 'fs_read', {}),
    ];
    expect(resumePoint(messages, 0)).toBe(2);
  });

  it('lists files changed by successful edits only', () => {
    const messages: Message[] = [
      prompt,
      call('w', 'fs_write', { path: 'new.ts', content: 'x' }), result('w', '{"ok": true, "path": "/w/new.ts"}'),
      call('e', 'fs_edit', { path: 'bad.ts', old_string: 'a', new_string: 'b' }), result('e', '{"ok": false, "error": "not found"}'),
      call('f', 'fs_edit', { path: 'src/a.ts' }), result('f', '[TOOL_ERROR] fs_edit failed: denied'),
      call('g', 'fs_edit', { path: 'src/b.ts' }), result('g', '{"ok": true}'),
      call('h', 'fs_edit', { path: 'src/b.ts' }), result('h', '{"ok": true}'),
      call('r', 'fs_read', { path: 'read.ts' }), result('r', '{"ok": true}'),
    ];
    expect(editedFiles(messages, 0, messages.length)).toEqual(['new.ts', 'src/b.ts']);
  });

  it('says what happened and names only recorded edits', () => {
    const messages: Message[] = [prompt, call('g', 'fs_edit', { path: 'src/b.ts' }), result('g', '{"ok": true}')];
    const note = recoveryPrompt(messages, 0, messages.length);
    expect(note).toMatch(/^\[recovery\] Your previous reply ended with neither text nor a tool call/);
    expect(note).toContain('do not start over');
    expect(note).toContain('Files written or edited in the steps above: src/b.ts.');
    expect(recoveryPrompt([prompt, call('r', 'fs_read', {}), result('r', 'x')], 0, 3)).not.toContain('Files written');
  });
});
