// @vitest-environment jsdom
/**
 * The session webview as a whole (`webview/session/main.ts`), driven by the
 * messages the host posts: the human-input form for a question asked twice,
 * a send the server refused, and box headers that are left alone when
 * nothing in them changed.
 */
import { beforeAll, describe, expect, it } from 'vitest';

const sent: Array<{ type: string; [k: string]: unknown }> = [];
const post = (data: unknown) => window.dispatchEvent(new MessageEvent('message', { data }));
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeAll(async () => {
  document.body.innerHTML = '<div id="root"></div>';
  (globalThis as any).acquireVsCodeApi = () => ({
    postMessage: (m: { type: string }) => sent.push(m),
    setState: () => undefined,
    getState: () => undefined,
  });
  (globalThis as any).requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
  await import('../../src/webview/session/main');
});

function seed(snapshot: Record<string, unknown>): void {
  post({ type: 'seed', snapshot: { metadata: {}, ...snapshot }, events: [] });
}

describe('the human-input form', () => {
  it('is drawn again when the same question is asked after an answer', async () => {
    seed({ id: 'w1', type: 'workflow', status: 'running' });
    const ask = { type: 'human_input_required', data: { prompt: 'Approve?', options: [{ name: 'yes', label: 'Yes' }], executionId: 'w1' } };
    post({ type: 'event', event: ask });
    await tick();
    const form = document.getElementById('humanInput')!;
    expect(form.hasAttribute('hidden')).toBe(false);
    (form.querySelector('.option-button') as HTMLButtonElement).click();
    await tick();
    expect(sent.some((m) => m.type === 'input')).toBe(true);

    post({ type: 'event', event: { type: 'human_input_received', data: {} } });
    post({ type: 'event', event: ask });
    await tick();
    expect(form.hasAttribute('hidden')).toBe(false);
    expect(form.querySelector('.option-button')?.textContent).toBe('Yes');
  });

  it('comes back when the answer could not be sent', async () => {
    seed({ id: 'w2', type: 'workflow', status: 'running' });
    post({ type: 'event', event: { type: 'human_input_required', data: { prompt: 'Ship?', options: [{ name: 'go', label: 'Go' }], executionId: 'w2' } } });
    await tick();
    const form = document.getElementById('humanInput')!;
    (form.querySelector('.option-button') as HTMLButtonElement).click();
    await tick();
    expect(form.hasAttribute('hidden')).toBe(true);

    post({ type: 'action-failed', message: 'not connected', action: 'input' });
    await tick();
    expect(form.hasAttribute('hidden')).toBe(false);
    expect(form.querySelector('.option-button')?.textContent).toBe('Go');
  });
});

describe('a question that takes several options', () => {
  it('shows checkboxes and answers with every ticked option', async () => {
    seed({ id: 'w3', type: 'chat', status: 'running' });
    post({ type: 'event', event: { type: 'human_input_required', data: {
      prompt: 'Which checks?', multiple: true, executionId: 'w3',
      options: [{ name: 'o0', label: 'lint' }, { name: 'o1', label: 'types', description: 'tsc' }, { name: 'o2', label: 'tests' }],
    } } });
    await tick();
    const form = document.getElementById('humanInput')!;
    const boxes = [...form.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
    expect(boxes).toHaveLength(3);
    expect(form.querySelector('.option-choice small')?.textContent).toBe('tsc');
    const submit = form.querySelector('.option-button') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    const before = sent.length;

    // A render that changes nothing must not clear what is ticked.
    boxes[2].click();
    boxes[0].click();
    post({ type: 'reflections', reflections: [] });
    await tick();
    expect(form.querySelectorAll<HTMLInputElement>('input[type=checkbox]')[0].checked).toBe(true);
    expect(submit.disabled).toBe(false);

    submit.click();
    await tick();
    expect(sent.slice(before)).toEqual([{ type: 'input', options: ['o0', 'o2'] }]);
    expect(form.hasAttribute('hidden')).toBe(true);

    // The failed answer puts the form back, unticked.
    post({ type: 'action-failed', message: 'not connected', action: 'input' });
    await tick();
    expect(form.hasAttribute('hidden')).toBe(false);
    expect(form.querySelectorAll<HTMLInputElement>('input[type=checkbox]')).toHaveLength(3);
  });
});

describe('a handoff note', () => {
  it('is rendered as markdown', async () => {
    seed({ id: 'f1', type: 'chat', status: 'idle' });
    post({ type: 'event', event: { type: 'notice', data: { level: 'info', markdown: true, message: 'Handoff note from OpenAI:\n\n## Goal\n\n**Ship** it' } } });
    await tick();
    const note = document.querySelector('.notice-text')!;
    expect(note.querySelector('h2')?.textContent).toBe('Goal');
    expect(note.querySelector('strong')?.textContent).toBe('Ship');
  });
});

describe('a refused send', () => {
  it('takes the echoed message out of the transcript and puts the text back in the composer', async () => {
    seed({ id: 'c1', type: 'chat', status: 'idle' });
    await tick();
    const input = document.getElementById('input') as HTMLTextAreaElement;
    input.value = 'hello there';
    (document.getElementById('send') as HTMLButtonElement).click();
    await tick();
    const send = sent.filter((m) => m.type === 'send').at(-1)!;
    expect(send.content).toBe('hello there');
    expect(document.querySelector('.bubble.user.pending')).not.toBeNull();
    expect(input.value).toBe('');

    post({ type: 'action-failed', message: 'refused', action: 'send', sendId: send.sendId });
    await tick();
    expect(document.querySelector('.bubble.user.pending')).toBeNull();
    expect(input.value).toBe('hello there');
  });
});

describe('box headers', () => {
  it('are not rewritten by a render that changes nothing in them', async () => {
    seed({ id: 'c2', type: 'chat', status: 'running' });
    post({ type: 'event', event: { type: 'subagent_started', data: { runId: 'r1', personaId: 'coder', personaName: 'Coder', instruction: 'do it' } } });
    await tick();
    const header = document.querySelector('.group-header') as HTMLElement;
    expect(header).not.toBeNull();
    const button = header.querySelector('.group-tool');
    // A message that changes nothing in the box still renders the whole pane.
    post({ type: 'reflections', reflections: [] });
    await tick();
    expect(header.querySelector('.group-tool')).toBe(button);
  });
});
