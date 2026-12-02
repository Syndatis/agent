/**
 * Where a turn can stop without the SDK's own end of it (an error while reading its
 * events, a stream that ends early, reads lost over and over, a request the bridge
 * cannot answer), the Python bridge must still send `turn_end`, or the session reads
 * running for ever. The bridge's turn-following code is played against a stand-in for
 * the SDK's event streams (test/fixtures/mistral_bridge_streams.py), so this needs
 * Python 3 but not the SDK; it is skipped where there is no `python3`.
 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

import { mistralAgentsBridgePath } from '../../../../src/services/agent/mistral-agents.js';

const python = spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0;
const bridgeDir = resolve(mistralAgentsBridgePath(), '..');
const script = resolve(__dirname, '../../../fixtures/mistral_bridge_streams.py');

interface Scenario { lines: Array<Record<string, any>>; interrupted: number; after: Array<string | null>; answers: unknown[] }
let results: Record<string, Scenario> = {};

(python ? describe : describe.skip)('the bridge following a turn it cannot follow to its end', () => {
  beforeAll(() => {
    const ran = spawnSync('python3', ['-I', '-B', script, bridgeDir], { encoding: 'utf8', timeout: 30_000 });
    expect(ran.status, ran.stderr).toBe(0);
    results = JSON.parse(ran.stdout.trim().split('\n').at(-1)!) as Record<string, Scenario>;
  });
  const ends = (name: string) => results[name].lines.filter((line) => line.type === 'turn_end');

  it('ends the turn as failed when reading its events raises, and stops what the SDK still runs for it', () => {
    expect(ends('raises')).toEqual([expect.objectContaining({ state: 'failed', turnId: 't1', error: expect.objectContaining({ message: 'Reading the turn failed: boom' }) })]);
    expect(results.raises.interrupted).toBe(1);
  });

  it("ends it as failed when the events stop before the turn's own end", () => {
    expect(ends('ends early')).toEqual([expect.objectContaining({ state: 'failed', error: expect.objectContaining({ message: "The turn's events ended before the turn did." }) })]);
  });

  it('resumes after the last event it saw when a read is lost, and gives up as failed after four losses', () => {
    expect(ends('lost four times')).toEqual([expect.objectContaining({ state: 'failed', error: expect.objectContaining({ message: 'The turn could not be followed to its end.' }) })]);
    expect(results['lost four times'].after).toEqual([null, 'e1', 'e1', 'e1']);
    expect(ends('lost twice, then ends')).toEqual([expect.objectContaining({ state: 'completed', text: 'done' })]);
    expect(results['lost twice, then ends'].interrupted).toBe(0);
  });

  it('stops the turn and says so when the SDK opens a request of a kind it has no answer for', () => {
    const lines = results['unknown callback'].lines;
    expect(lines[0]).toMatchObject({ type: 'notice', level: 'warning', message: expect.stringContaining('"telepathy"') });
    expect(results['unknown callback'].interrupted).toBe(1);
    expect(ends('unknown callback')).toHaveLength(1);
  });

  it('declines a sign-in for every source it names, so the turn is not left waiting on it', () => {
    expect(results['sign in'].answers).toEqual([['c1', ['SignInAnswer', ['github', 'notion'], []]]]);
    expect(results['sign in'].lines[0]).toMatchObject({ type: 'notice', level: 'warning' });
    expect(ends('sign in')).toEqual([expect.objectContaining({ state: 'completed' })]);
  });
});
