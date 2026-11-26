/**
 * Only a deletion the knowledge base blocked can be forced: `force=1` skips
 * the knowledge base and nothing else, so offering it for the rules file or
 * the TODO store leads to the same 503 again.
 */
import { describe, expect, it } from 'vitest';

import { ApiError } from '../../src/api/types';
import { knowledgeBlocksDeletion } from '../../src/commands/workspace';

describe('knowledgeBlocksDeletion', () => {
  it('is true when the knowledge base refused, up front or as the step that failed', () => {
    expect(knowledgeBlocksDeletion(new ApiError('x', 503, { error: 'The knowledge base is unavailable, so the knowledge filed under this could not be deleted (down).' }))).toBe(true);
    expect(knowledgeBlocksDeletion(new ApiError('x', 503, { error: 'partly deleted', partial: true, deletion: { failed: { step: 'knowledge', error: 'down' } } }))).toBe(true);
  });

  it('is false for the rules file, the TODO store, or any other failure', () => {
    expect(knowledgeBlocksDeletion(new ApiError('x', 503, { error: "The rules file cannot be written, so this project's rules could not be deleted (EACCES)." }))).toBe(false);
    expect(knowledgeBlocksDeletion(new ApiError('x', 503, { error: 'The TODO store is unavailable, so the TODO lists filed under this could not be removed (locked).' }))).toBe(false);
    expect(knowledgeBlocksDeletion(new ApiError('x', 500, { error: 'The knowledge base is unavailable' }))).toBe(false);
    expect(knowledgeBlocksDeletion(new Error('The knowledge base is unavailable'))).toBe(false);
  });
});
