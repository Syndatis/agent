import { Worker } from 'node:worker_threads';

export interface SearchHit {
  line: number;
  column: number;
  match: string;
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { lines, source, flags, limit } = workerData;
const re = new RegExp(source, flags);
const hits = [];
for (let i = 0; i < lines.length; i++) {
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(lines[i])) !== null) {
    hits.push({ line: i + 1, column: m.index + 1, match: m[0] });
    if (hits.length > limit) break;
    if (m.index === re.lastIndex) {
      const code = lines[i].codePointAt(re.lastIndex);
      re.lastIndex += re.unicode && code > 0xffff ? 2 : 1;
    }
  }
  if (hits.length > limit) break;
}
parentPort.postMessage(hits);
`;

/** Bound long-line regex work without blocking the server's event loop. */
export async function searchInWorker(
  lines: string[], re: RegExp, limit: number, signal?: AbortSignal,
): Promise<SearchHit[]> {
  if (signal?.aborted) throw new Error('Search was interrupted.');
  const worker = new Worker(WORKER_SOURCE, {
    eval: true, execArgv: [], workerData: { lines, source: re.source, flags: re.flags, limit },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<SearchHit[]>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(
        'Search exceeded its time budget. Use a literal or a bounded pattern, or fs_read with start_char and max_chars.',
      )), 1_000);
      abort = () => reject(new Error('Search was interrupted.'));
      signal?.addEventListener('abort', abort, { once: true });
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', (code) => reject(new Error(`Search worker exited before returning results (${code}).`)));
    });
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
    await worker.terminate();
  }
}
