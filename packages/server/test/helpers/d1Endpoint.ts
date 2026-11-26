import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const D1_REVISION = 'a6bce774e6dde338dcc3036ceb5d91f78bf4c19e';
export const RUN_D1_TESTS = process.env.SYNDATIS_RUN_D1_TESTS === '1' && process.env.SYNDATIS_SKIP_LIVE_TESTS !== '1';
export interface D1Endpoint {
  baseUrl: string;
  model: string;
  revision: string;
  devices: string[];
  torch: string;
  evidence: string;
  requests: () => Promise<Array<{ request: { state: { toolCall: unknown; userMessages: string[] } }; response: unknown; elapsed_s: number }>>;
  close: () => Promise<void>;
}

export async function startD1Endpoint(): Promise<D1Endpoint> {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const scratchRoot = join(root, '.synagent/scratch/native-permissions-d1');
  await mkdir(scratchRoot, { recursive: true });
  const scratch = await mkdtemp(join(scratchRoot, 'integration-'));
  const evidence = join(root, '.synagent/artifacts/native-permissions-d1', basename(scratch));
  await mkdir(evidence, { recursive: true });
  const hubCache = process.env.HF_HUB_CACHE ?? join(process.env.HF_HOME ?? join(homedir(), '.cache/huggingface'), 'hub');
  const modelDir = process.env.SYNDATIS_D1_MODEL_DIR ?? join(hubCache, 'models--LiquidAI--d1-2B/snapshots', D1_REVISION);
  if (!existsSync(join(modelDir, 'config.json'))) throw new Error('Cached d1-2B is missing. Set SYNDATIS_D1_MODEL_DIR to a local checkpoint; this test never downloads a model.');
  const python = process.env.SYNDATIS_D1_PYTHON ?? 'python3';
  const log = join(evidence, 'requests.jsonl');
  const child = spawn(python, [fileURLToPath(new URL('../fixtures/d1_server.py', import.meta.url)), '--model-dir', resolve(modelDir), '--requests-log', log], {
    cwd: root,
    env: { ...process.env, PYTHONPATH: process.env.SYNDATIS_D1_PYTHONPATH ?? process.env.PYTHONPATH,
      HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_MODULES_CACHE: join(scratch, 'hf-modules'), TMPDIR: scratch,
      CUDA_VISIBLE_DEVICES: '', HIP_VISIBLE_DEVICES: '', ROCR_VISIBLE_DEVICES: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = Promise.resolve();
  const saveLog = (file: string, chunk: Buffer) => { logs = logs.then(() => appendFile(join(evidence, file), chunk)); };
  child.stdout.on('data', chunk => saveLog('stdout.log', chunk));
  child.stderr.on('data', chunk => saveLog('stderr.log', chunk));
  const exited = new Promise<void>(resolve => { child.once('close', () => resolve()); });
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const kill = setTimeout(() => child.kill('SIGKILL'), 2000);
    try { await exited; await logs; } finally { clearTimeout(kill); }
  };
  try {
    const metadata = await new Promise<Omit<D1Endpoint, 'evidence' | 'requests' | 'close'>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`d1-2B startup timed out; see ${evidence}/stderr.log`)), 120000);
      let buffer = '';
      child.stdout.on('data', chunk => {
        buffer += chunk.toString();
        const line = buffer.split('\n').find(line => line.startsWith('{'));
        if (!line) return;
        try {
          const value = JSON.parse(line);
          if (value.ready) { clearTimeout(timer); resolve(value); }
        } catch { /* Wait for a complete readiness line. */ }
      });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => { clearTimeout(timer); reject(new Error(`d1-2B exited (${code}); see ${evidence}/stderr.log`)); });
    });
    if (metadata.devices.length !== 1 || metadata.devices[0] !== 'cpu') throw new Error('d1 integration must run on CPU.');
    await writeFile(join(evidence, 'metadata.json'), JSON.stringify(metadata, null, 2));
    return { ...metadata, evidence, close, requests: async () => {
      const text = await readFile(log, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
      return text.trim() ? text.trim().split('\n').map(line => JSON.parse(line)) : [];
    } };
  } catch (error) { await close(); throw error; }
}
