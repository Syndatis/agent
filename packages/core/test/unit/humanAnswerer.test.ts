/**
 * The executor-as-human answerer: the caller's model standing in for the
 * human at a workflow's HITL. Covers the pure parsing/prompt pieces and the
 * spawn-side handler that turns answers into workflow transitions — including
 * the two ways a run ends (the answerer declares the task done, or the prompt
 * cap trips).
 */
import { describe, expect, it, vi } from 'vitest';

import {
  buildAnswererUserPrompt,
  makeExecutorAnswerer,
  parseHumanAnswer,
} from '../../src/agents/human-answerer.js';
import type { HumanAnswerRequest } from '../../src/agents/workflow-spawn.js';

const askOption = {
  name: 'ask',
  label: 'Submit request',
  requiredParams: [{ name: 'query', type: 'text', label: 'Your request', required: true }],
};

const req = (over: Partial<HumanAnswerRequest> = {}): HumanAnswerRequest => ({
  delegatedTask: 'review the auth module',
  transcript: 'user: please review auth\nassistant → called: run_adversarial_review',
  workflowOutput: '',
  prompt: 'What would you like reviewed?',
  options: [askOption],
  round: 1,
  ...over,
});

describe('parseHumanAnswer', () => {
  it('reads a clean JSON answer', () => {
    expect(parseHumanAnswer('{"option":"ask","params":{"query":"the auth module"}}', [askOption])).toEqual({
      option: 'ask',
      params: { query: 'the auth module' },
    });
  });

  it('reads {done:true} as an end signal', () => {
    expect(parseHumanAnswer('The task is complete. {"done": true}', [askOption])).toEqual({ done: true });
  });

  it('digs the JSON out of surrounding prose or a code fence', () => {
    const fenced = 'Here is my answer:\n```json\n{"option":"ask","params":{"query":"x"}}\n```\ndone.';
    expect(parseHumanAnswer(fenced, [askOption])).toEqual({ option: 'ask', params: { query: 'x' } });
  });

  it('falls back to raw text for a single-option, single-text-param question', () => {
    // The model ignored the format and just answered the question.
    expect(parseHumanAnswer('the auth module, focusing on the token refresh', [askOption])).toEqual({
      option: 'ask',
      params: { query: 'the auth module, focusing on the token refresh' },
    });
  });

  it('returns an empty answer when nothing is parseable and no safe default exists', () => {
    const twoOpts = [
      { name: 'a', label: 'A' },
      { name: 'b', label: 'B' },
    ];
    expect(parseHumanAnswer('¯\\_(ツ)_/¯', twoOpts)).toEqual({});
  });
});

describe('buildAnswererUserPrompt', () => {
  it('carries the delegated task, transcript, workflow output and options', () => {
    const prompt = buildAnswererUserPrompt(
      req({ workflowOutput: 'Found 2 issues in token refresh.' }),
    );
    expect(prompt).toContain('review the auth module');
    expect(prompt).toContain('run_adversarial_review');
    expect(prompt).toContain('Found 2 issues in token refresh.');
    expect(prompt).toContain('"ask"');
    expect(prompt).toContain('query (text): Your request');
  });

  it('marks the opening question as having no prior workflow output', () => {
    expect(buildAnswererUserPrompt(req())).toContain('this is its first question');
  });
});

describe('makeExecutorAnswerer', () => {
  it('runs one inference and parses its reply', async () => {
    const infer = vi.fn().mockResolvedValue('{"option":"ask","params":{"query":"auth"}}');
    const answerer = makeExecutorAnswerer(infer);
    const answer = await answerer(req());
    expect(answer).toEqual({ option: 'ask', params: { query: 'auth' } });
    expect(infer).toHaveBeenCalledOnce();
  });

  it('ends the run rather than looping if the stand-in inference throws', async () => {
    const answerer = makeExecutorAnswerer(vi.fn().mockRejectedValue(new Error('model down')));
    expect(await answerer(req())).toEqual({ done: true });
  });
});
