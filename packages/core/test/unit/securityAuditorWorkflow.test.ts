import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { afterEach, describe, expect, it } from 'vitest';

import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory.js';
import { WorkflowMemory } from '../../src/agents/workflow-memory.js';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import type { Response } from '../../src/classes/LLMExecutor.js';
import { ProviderExecutorFactory } from '../../src/providers/ProviderExecutor.js';
import { validateAdhocWorkflowDefinition } from '../../src/services/AdhocWorkflowService.js';
import { WorkflowService } from '../../src/services/WorkflowService.js';
import type { DecisionStateConfig, ForeachStateConfig, SimpleTaskStateConfig, StateGraphConfig } from '../../src/types/state-machine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workflowPath = path.resolve(__dirname, '../../workflows/security-auditor.json');
const scratchBase = path.resolve(__dirname, '../../.synagent/scratch');

class NoopExecutor extends BaseLLMExecutor {
  async execute(): Promise<Response> {
    return { content: '' };
  }
}

function loadWorkflow(): StateGraphConfig {
  return JSON.parse(fs.readFileSync(workflowPath, 'utf8')) as StateGraphConfig;
}

const tempDirs: string[] = [];
function makeFixtureDir(tag: string): string {
  fs.mkdirSync(scratchBase, { recursive: true });
  const dir = fs.mkdtempSync(path.join(scratchBase, `security-auditor-${tag}-`));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.security-audit', 'work'), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('security-auditor.json v3.0.0', () => {
  it('passes workflow validation, ad-hoc checks, and builds into a valid StateMachineAgent', () => {
    const config = loadWorkflow();
    expect(config.version).toBe('3.0.0');
    expect(config.initialState).toBe('discover_threat_model');
    expect(WorkflowService.validate(config).issues).toEqual([]);
    expect(validateAdhocWorkflowDefinition(config).issues).toEqual([]);

    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(config, { executor: new NoopExecutor() as any });
    expect(agent.getCurrentState()).toBe('discover_threat_model');
  });

  it('enforces entry-point parallel architecture with zero $memory() full dumps', () => {
    const config = loadWorkflow();
    const byName = new Map(config.states.map((s) => [s.name, s]));

    // No state may dump the entire memory store via $memory().
    for (const s of config.states) {
      const prompt = (s as SimpleTaskStateConfig).prompt ?? '';
      expect(prompt, `state ${s.name} uses $memory()`).not.toMatch(/\$memory\(\s*\)/);
    }

    // Both loops are parallel Foreach states with bounded concurrency and no delegates in workers.
    for (const [loopName, workerName] of [
      ['trace_loop', 'trace_entrypoint'],
      ['verify_loop', 'verify_chain'],
    ]) {
      const loop = byName.get(loopName) as ForeachStateConfig;
      expect(loop?.type).toBe('Foreach');
      expect(loop.parallel).toBe(true);
      expect(loop.maxParallel).toBeGreaterThan(1);
      expect(loop.repeatTransition).toBe(workerName);

      const worker = byName.get(workerName) as SimpleTaskStateConfig;
      expect(worker?.type).toBe('SimpleTask');
      expect(worker.abilities).not.toContain('skill:delegate');
    }

    // Both collation steps are deterministic auto-Decision states backed by executable scripts.
    for (const stateName of ['collate_chains', 'collate_findings']) {
      const st = byName.get(stateName) as DecisionStateConfig;
      expect(st?.type).toBe('Decision');
      expect(st.mode).toBe('auto');
      expect(st.decisionProvider?.type).toBe('executable');
    }

    // Declared outputParameters match End state's outputParams.
    const end = byName.get('end') as any;
    expect(config.outputParameters?.map((p) => p.name).sort()).toEqual([...end.outputParams].sort());
  });

  it('executes deterministic providers end-to-end: dedup, severity sort, malformed resilience, and exact counts', async () => {
    const config = loadWorkflow();
    const byName = new Map(config.states.map((s) => [s.name, s]));
    const dir = makeFixtureDir('full');
    const work = path.join(dir, '.security-audit', 'work');

    const mem = new WorkflowMemory();
    mem.set('project_directory', dir);
    const ctx = { params: new Map<string, unknown>(), allowTrusted: true, memory: mem, workingDirectory: dir };

    // 1. Entrypoints (wrapped in markdown fence to test resilience).
    fs.writeFileSync(
      path.join(work, 'entrypoints.json'),
      '```json\n' +
        JSON.stringify([
          { id: 'EP-01', name: 'HTTP icon fetcher', kind: 'outbound_fetch', boundary: 'remote -> local_net', entry_file: `${dir}/fetch.py` },
          { id: 'EP-02', name: 'Privileged reset', kind: 'privilege_boundary', boundary: 'local_user -> root', entry_file: `${dir}/reset.sh` },
        ]) +
        '\n```',
    );
    fs.writeFileSync(path.join(work, 'known_vulns.json'), JSON.stringify([{ id: 'CVE-2026-0001', affects: 'demo@1.0' }]));

    const traceLoop = byName.get('trace_loop') as ForeachStateConfig;
    const epRes = await ProviderExecutorFactory.execute(traceLoop.collectionProvider, ctx);
    expect(epRes.success).toBe(true);
    expect(Array.isArray(epRes.data)).toBe(true);
    expect((epRes.data as any[]).length).toBe(2);

    // 2. Per-entry-point traces: duplicate chain across two EPs, severity ordering, plus one corrupt file.
    fs.writeFileSync(
      path.join(work, 'ep_0.json'),
      JSON.stringify({
        ep_index: 0,
        entry_point_id: 'EP-01',
        boundary: 'remote -> local_net',
        chains: [
          {
            entry_point_id: 'EP-01',
            title: 'SSRF in icon fetch',
            vuln_class: 'SSRF',
            origin: 'trace',
            boundary_crossed: 'remote -> local_net',
            severity_estimate: 'LOW',
            entry_location: 'fetch.py:10 (fetch_icon)',
            sink_location: 'fetch.py:42 (urllib.urlopen)',
            hops: [{ file: 'fetch.py', line: 10, symbol: 'fetch_icon', detail: 'href from HTML' }],
            affected_files: ['fetch.py'],
            related_cves: ['CWE-918'],
          },
        ],
        hardening_notes: [{ entry_point_id: 'EP-01', title: 'Same-user symlink write', file: 'fetch.py', line: 70 }],
        ruled_out: [{ target: 'fetch.py:90', reason: 'sanitized', control: 'allowlist' }],
      }),
    );
    fs.writeFileSync(
      path.join(work, 'ep_1.json'),
      JSON.stringify({
        ep_index: 1,
        entry_point_id: 'EP-02',
        boundary: 'local_user -> root',
        chains: [
          {
            entry_point_id: 'EP-02',
            title: 'Duplicate SSRF hit from sibling',
            vuln_class: 'SSRF',
            origin: 'trace',
            boundary_crossed: 'remote -> local_net',
            severity_estimate: 'LOW',
            entry_location: 'other.py:5',
            sink_location: 'fetch.py:42 (urllib.urlopen)',
            hops: [{ file: 'other.py', line: 5, symbol: 'wrapper', detail: 'calls fetch_icon' }],
            affected_files: ['other.py'],
            related_cves: ['CVE-2026-0001'],
          },
          {
            entry_point_id: 'EP-02',
            title: 'World-readable LUKS key window',
            vuln_class: 'Secret Disclosure',
            origin: 'trace',
            boundary_crossed: 'local_user -> root',
            severity_estimate: 'HIGH',
            entry_location: 'reset.sh:420',
            sink_location: 'reset.sh:435 (printf >)',
            hops: [{ file: 'reset.sh', line: 435, symbol: 'stage_key', detail: 'created 0644 before chmod 600' }],
            affected_files: ['reset.sh'],
            related_cves: [],
          },
        ],
        hardening_notes: [],
        ruled_out: [],
      }),
    );
    fs.writeFileSync(path.join(work, 'ep_2.json'), '{not valid json');

    const collateChains = byName.get('collate_chains') as DecisionStateConfig;
    const ccRes = await ProviderExecutorFactory.execute(collateChains.decisionProvider!, ctx);
    expect(ccRes.success).toBe(true);
    expect(ccRes.data).toEqual({
      chainCount: 2,
      hardeningCount: 1,
      ruledOutCount: 1,
      epFilesRead: 3,
      parseErrorCount: 1,
    });

    // 3. Verify loop loads deduplicated, severity-sorted chains (HIGH first, merged affected_files on SSRF).
    const verifyLoop = byName.get('verify_loop') as ForeachStateConfig;
    const chainsRes = await ProviderExecutorFactory.execute(verifyLoop.collectionProvider, ctx);
    expect(chainsRes.success).toBe(true);
    const chains = chainsRes.data as any[];
    expect(chains).toHaveLength(2);
    expect(chains[0].id).toBe('C-01');
    expect(chains[0].severity_estimate).toBe('HIGH');
    expect(chains[1].id).toBe('C-02');
    expect(chains[1].affected_files).toEqual(['fetch.py', 'other.py']);
    expect(chains[1].related_cves).toEqual(['CWE-918', 'CVE-2026-0001']);

    // 4. Write verification findings across all 5 statuses (including a duplicate hardening item).
    fs.writeFileSync(
      path.join(work, 'finding_0.json'),
      JSON.stringify({ id: 'C-01', entry_point_id: 'EP-02', title: 'World-readable LUKS key window', file: 'reset.sh', location: 'reset.sh:435', status: 'CONFIRMED', severity: 'MEDIUM' }),
    );
    fs.writeFileSync(
      path.join(work, 'finding_1.json'),
      JSON.stringify({ id: 'C-02', entry_point_id: 'EP-01', title: 'SSRF in icon fetch', file: 'fetch.py', location: 'fetch.py:42', status: 'SUSPICIOUS', severity: 'LOW' }),
    );
    fs.writeFileSync(
      path.join(work, 'finding_2.json'),
      JSON.stringify({ id: 'C-03', entry_point_id: 'EP-01', title: 'Same-user symlink write', file: 'fetch.py', location: 'fetch.py:70', status: 'HARDENING', severity: 'LOW' }),
    );
    fs.writeFileSync(
      path.join(work, 'finding_3.json'),
      JSON.stringify({ id: 'C-04', entry_point_id: 'EP-02', title: 'Guarded path', file: 'reset.sh', location: 'reset.sh:10', status: 'SANITIZED', severity: 'NONE' }),
    );
    fs.writeFileSync(
      path.join(work, 'finding_4.json'),
      JSON.stringify({ id: 'C-05', entry_point_id: 'EP-02', title: 'Dead code', file: 'reset.sh', location: 'reset.sh:20', status: 'FALSE_POSITIVE', severity: 'NONE' }),
    );

    const collateFindings = byName.get('collate_findings') as DecisionStateConfig;
    const cfRes = await ProviderExecutorFactory.execute(collateFindings.decisionProvider!, ctx);
    expect(cfRes.success).toBe(true);
    expect(cfRes.data).toEqual({
      entryPointCount: 2,
      chainCount: 2,
      totalFindings: 5,
      confirmedCount: 1,
      suspiciousCount: 1,
      hardeningCount: 1,
      sanitizedCount: 1,
      falsePositiveCount: 1,
      knownVulnCount: 1,
      parseErrorCount: 1,
    });

    const index = JSON.parse(fs.readFileSync(path.join(work, 'findings_index.json'), 'utf8'));
    expect(index.confirmed[0].report_id).toBe('F-01');
    expect(index.suspicious[0].report_id).toBe('F-02');
    expect(index.hardening).toHaveLength(1);
    expect(index.parse_errors).toHaveLength(1);
  });

  it('handles zero-chain runs and scope-gate abort outputs cleanly', async () => {
    const config = loadWorkflow();
    const byName = new Map(config.states.map((s) => [s.name, s]));
    const dir = makeFixtureDir('empty');
    const work = path.join(dir, '.security-audit', 'work');

    const mem = new WorkflowMemory();
    mem.set('project_directory', dir);
    const ctx = { params: new Map<string, unknown>(), allowTrusted: true, memory: mem, workingDirectory: dir };

    fs.writeFileSync(path.join(work, 'entrypoints.json'), JSON.stringify([{ id: 'EP-01', name: 'CLI', entry_file: `${dir}/cli.sh` }]));
    fs.writeFileSync(path.join(work, 'known_vulns.json'), '[]');
    fs.writeFileSync(
      path.join(work, 'ep_0.json'),
      JSON.stringify({ ep_index: 0, entry_point_id: 'EP-01', chains: [], hardening_notes: [{ title: 'Add --', file: 'cli.sh', line: 5 }], ruled_out: [] }),
    );

    const ccRes = await ProviderExecutorFactory.execute((byName.get('collate_chains') as DecisionStateConfig).decisionProvider!, ctx);
    expect(ccRes.success).toBe(true);
    expect((ccRes.data as any).chainCount).toBe(0);

    const cfRes = await ProviderExecutorFactory.execute((byName.get('collate_findings') as DecisionStateConfig).decisionProvider!, ctx);
    expect(cfRes.success).toBe(true);
    expect(cfRes.data).toMatchObject({ entryPointCount: 1, totalFindings: 0, confirmedCount: 0, hardeningCount: 1 });

    // Scope-gate abort path: extract_outputs still returns clean zeroes without throwing.
    const abortMem = new WorkflowMemory();
    abortMem.set('audit_report_path', '');
    abortMem.set('audit_summary', 'Scope not resolved.');
    const extract = byName.get('extract_outputs') as DecisionStateConfig;
    const exRes = await ProviderExecutorFactory.execute(extract.decisionProvider!, {
      params: new Map(),
      allowTrusted: true,
      memory: abortMem,
    });
    expect(exRes.success).toBe(true);
    expect(exRes.data).toEqual({
      auditReportPath: '',
      summary: 'Scope not resolved.',
      entryPointCount: 0,
      totalFindings: 0,
      confirmedCount: 0,
      suspiciousCount: 0,
      hardeningCount: 0,
      falsePositiveCount: 0,
      sanitizedCount: 0,
      knownVulnCount: 0,
    });
  });

  it('flags a zero-finding partial report when chains were traced but verification produced nothing', async () => {
    const config = loadWorkflow();
    const byName = new Map(config.states.map((s) => [s.name, s]));
    const collate = byName.get('collate_findings') as DecisionStateConfig;
    const incomplete = collate.transitions!.find((t) => t.name === 'incomplete')!;
    expect(incomplete.target).toBe('partial_report_gate');

    const ctx = { params: new Map<string, unknown>(), allowTrusted: true };
    const fires = await ProviderExecutorFactory.execute(
      { type: 'expression', expression: incomplete.condition!, trusted: true },
      { ...ctx, result: { chainCount: 31, totalFindings: 0 } },
    );
    expect(fires.success && fires.data).toBe(true);
    const normal = await ProviderExecutorFactory.execute(
      { type: 'expression', expression: incomplete.condition!, trusted: true },
      { ...ctx, result: { chainCount: 31, totalFindings: 5 } },
    );
    expect(normal.success && normal.data).toBe(false);
    const zeroChains = await ProviderExecutorFactory.execute(
      { type: 'expression', expression: incomplete.condition!, trusted: true },
      { ...ctx, result: { chainCount: 0, totalFindings: 0 } },
    );
    expect(zeroChains.success && zeroChains.data).toBe(false);

    const gate = byName.get('partial_report_gate') as DecisionStateConfig;
    const params = new Map<string, unknown>([
      ...Object.entries(incomplete.parameterMappings ?? {}).map(([k, v]) => [k, v === 'result.chainCount' ? 31 : v === 'result.parseErrorCount' ? 2 : 9] as [string, unknown]),
    ]);
    const result = await ProviderExecutorFactory.execute(gate.decisionProvider!, { ...ctx, params });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      auditReportPath: '',
      totalFindings: 0,
      entryPointCount: 9,
    });
    expect((result.data as any).summary).toContain('31 chains were traced but 0 findings were verified');
  });
});
