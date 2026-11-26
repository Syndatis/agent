/**
 * The keys agents file entries by, and the rules their writes are held to: a
 * type from a short list (variants mapped, the rest refused with the list),
 * a size cap, records told apart from claims, and a new topic pointed at the
 * existing one it nearly matches.
 */
import { describe, expect, it } from 'vitest';

import {
  CLAIM_CONTENT_LIMIT,
  CLAIM_EVIDENCE_LIMIT,
  CLAIM_TITLE_LIMIT,
  checkClaimContent,
  checkClaimFields,
  recordHint,
  resolveAgentType,
  resolveReadType,
  similarTopics,
} from '../../src/services/knowledge/taxonomy.js';

describe('the type an agent files under', () => {
  it('is one of the list, in any case', () => {
    expect(resolveAgentType('Library')).toEqual({ type: 'library', asked: 'library' });
    expect(resolveAgentType('record')).toEqual({ type: 'record', asked: 'record' });
  });

  it('maps an obvious variant, keeping what followed a slash', () => {
    expect(resolveAgentType('library/gpu')).toEqual({ type: 'library', asked: 'library/gpu', qualifier: 'gpu' });
    expect(resolveAgentType('libraries').type).toBe('library');
    expect(resolveAgentType('Benchmark').type).toBe('record');
    expect(resolveAgentType('benchmarks').type).toBe('record');
    expect(resolveAgentType('repo').type).toBe('project');
  });

  it('refuses anything else, listing the choices', () => {
    expect(() => resolveAgentType('my-rpg-engine')).toThrow(
      /must be one of library, tool, api, hardware, convention, project, dataset, record \(got 'my-rpg-engine'\)/,
    );
    expect(() => resolveAgentType(undefined)).toThrow(/`type` is required: one of library/);
  });

  it('sends the internal types to their own tools', () => {
    expect(() => resolveAgentType('guideline')).toThrow(/use guideline_add/);
    expect(() => resolveAgentType('activity-log')).toThrow(/use activity_log/);
  });

  it('as a read filter, also takes the internal types, and says a subject is a topic', () => {
    expect(resolveReadType('guideline')).toBe('guideline');
    expect(resolveReadType('library/gpu')).toBe('library');
    expect(resolveReadType('  ')).toBeUndefined();
    expect(() => resolveReadType('trial-runner')).toThrow(/pass it as `topic`/);
  });
});

describe('the size of an entry', () => {
  it('is capped, and the refusal says what to do instead', () => {
    expect(() => checkClaimContent('x'.repeat(CLAIM_CONTENT_LIMIT))).not.toThrow();
    expect(() => checkClaimContent('x'.repeat(CLAIM_CONTENT_LIMIT + 1))).toThrow(
      /4,001 characters; an entry holds at most 4,000 \(aim for 1,500 or less\)\. Split it into separate claims.*file and cite its path/,
    );
  });

  it('caps the title and the evidence too, so neither carries what the content cap keeps out', () => {
    expect(() => checkClaimFields({ title: 't'.repeat(CLAIM_TITLE_LIMIT), evidence: 'e'.repeat(CLAIM_EVIDENCE_LIMIT) })).not.toThrow();
    expect(() => checkClaimFields({ title: 't'.repeat(CLAIM_TITLE_LIMIT + 1) })).toThrow(/`title` is 201 characters; a title holds at most 200/);
    expect(() => checkClaimFields({ evidence: 'e'.repeat(30_000) })).toThrow(/`evidence` is 30,000 characters; evidence holds at most 2,000/);
    expect(() => checkClaimFields({ content: 'x'.repeat(CLAIM_CONTENT_LIMIT + 1) })).toThrow(/`content` is 4,001/);
    expect(() => checkClaimFields({})).not.toThrow();
  });
});

describe('records', () => {
  it('a claim that reads like one gets a hint, a plain claim none', () => {
    expect(recordHint('Stage B native single samples', 'Measured 2026-10-23 at a3bfbfd0: 9.98 t/s.'))
      .toMatch(/^This reads like a record \(a date \(2026-10-23\)\)\. .*kb_update type 'record'/);
    expect(recordHint('6aa81b88e nextn hammer B gives PASS 0/8', 'Hammer B.')).toMatch(/a commit \(6aa81b88e\), PASS/);
    expect(recordHint('Trial 3 of the MTP width sweep', 'Width 3 wins.')).toMatch(/'Trial'/);
    expect(recordHint('ggml_permute truncates 64-bit strides', 'ne and nb are int[4], so a 2 GiB stride wraps.')).toBeUndefined();
  });
});

describe('topics', () => {
  const known = [
    { topic: 'rocm-llama.cpp', count: 27 },
    { topic: 'llama.cpp', count: 90 },
    { topic: 'ggml', count: 32 },
  ];

  it('a new one close to an existing one is pointed at it', () => {
    expect(similarTopics('rocm-llama-cpp', known)).toEqual([{ topic: 'rocm-llama.cpp', count: 27 }]);
    expect(similarTopics('rocm-llama', known)).toEqual([{ topic: 'rocm-llama.cpp', count: 27 }]);
    expect(similarTopics('lama.cpp', known)).toEqual([{ topic: 'llama.cpp', count: 90 }]);
  });

  it('an existing one, or an unrelated one, is not', () => {
    expect(similarTopics('ggml', known)).toEqual([]);
    expect(similarTopics('whisper.cpp', known)).toEqual([]);
    expect(similarTopics('gguf', known)).toEqual([]);
  });
});
