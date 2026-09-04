/**
 * Scoping rules for the Sessions view.
 *
 * These decide what a user sees when they open the view, and getting them
 * wrong is close to invisible: the tree just comes up empty, which reads as
 * "my history is gone" rather than "everything was filtered out". The rules
 * that matter most are the permissive ones — a chat with no recorded
 * directory, and a chat run below the workspace root — because those two
 * between them accounted for the bulk of a real history going missing.
 */
import { describe, expect, it } from 'vitest';

import { inProject } from '../../src/views/sessions-tree';

describe('inProject', () => {
  it('shows everything when no project is open', () => {
    expect(inProject(undefined, '/home/dev/lemonade')).toBe(true);
    expect(inProject(undefined, undefined)).toBe(true);
  });

  it('shows a chat recorded in the open project', () => {
    expect(inProject('/home/dev/lemonade', '/home/dev/lemonade')).toBe(true);
  });

  it('hides a chat from a different project', () => {
    expect(inProject('/home/dev/lemonade', '/home/dev/llama.cpp')).toBe(false);
  });

  it('shows a chat with no recorded directory', () => {
    // The field was added late; treating "unknown" as "somewhere else" hid
    // the entire back-catalogue behind an empty view.
    expect(inProject('/home/dev/lemonade', undefined)).toBe(true);
    expect(inProject('/home/dev/lemonade', '')).toBe(true);
  });

  it('shows a chat run in a subdirectory of the open project', () => {
    expect(inProject('/devel/repo', '/devel/repo/packages/harness')).toBe(true);
  });

  it('does not treat a sibling with a shared prefix as a subdirectory', () => {
    expect(inProject('/devel/repo', '/devel/repo-other')).toBe(false);
  });

  it('ignores a trailing separator on either side', () => {
    expect(inProject('/devel/repo/', '/devel/repo')).toBe(true);
    expect(inProject('/devel/repo', '/devel/repo/')).toBe(true);
  });

  it('does not promote a parent directory into the project', () => {
    expect(inProject('/devel/repo/packages/harness', '/devel/repo')).toBe(false);
  });
});
