import type { Tool } from '../../../classes/LLMExecutor.js';
import { getSessionContext } from '../../../lib/session-context.js';
import {
  getHardwareQueueProvider,
  type HardwareQueueStatus,
} from '../../../services/hardware-queue.js';
import type { NativePlugin } from '../../types.js';

/** Ability a workflow state declares to get the queue tools. */
export const HARDWARE_QUEUE_ABILITY = 'hardware:queue';

/** Default wait budget for an acquire, in seconds. */
const DEFAULT_TIMEOUT_SECONDS = 900;
const MAX_TIMEOUT_SECONDS = 86_400;

function fail(message: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ok: false, error: message, ...extra });
}

/**
 * The one tool of the plugin. `action` keeps the surface small for the
 * model: acquire blocks until the scheduler grants the resource, release
 * frees a grant (by id, or every grant this session holds on a resource),
 * status reports queue depth without waiting.
 */
const hardwareQueue: Tool = {
  name: 'hardware_queue',
  description:
    'Queue for a shared hardware resource (gpu, cpu, disk, or any named resource) and wait until the ' +
    'scheduler grants it. The queue is shared by every session and grants round-robin ACROSS sessions, ' +
    'so no session hogs a resource: if session A queues tasks 1,2,3 and session B queues 4,5, they run ' +
    '1,4,2,5,3. Actions: "acquire" (blocks until granted — do the work, then "release"), "release" ' +
    '(free a grant by id, or every grant this session holds on a resource), "status" (queue depth and ' +
    'holders, returns immediately).',
  parameters: [
    {
      name: 'action',
      type: 'string',
      description: '"acquire", "release" or "status".',
      required: true,
      enum: ['acquire', 'release', 'status'],
    },
    {
      name: 'resource',
      type: 'string',
      description:
        'Resource to queue on, e.g. "gpu", "cpu", "disk". Required for acquire/release; optional for status (omit for every resource).',
      required: false,
    },
    {
      name: 'slots',
      type: 'integer',
      description: 'Slots of the resource this grant needs (default 1). A resource has a fixed capacity (default 1).',
      required: false,
    },
    {
      name: 'timeout_seconds',
      type: 'integer',
      description: `How long to wait for a grant before reporting back (default ${DEFAULT_TIMEOUT_SECONDS}). On expiry the call returns "still queued" with the position — call again to keep waiting.`,
      required: false,
    },
    {
      name: 'label',
      type: 'string',
      description: 'Free-form label for this request, shown in status output (e.g. "llama-bench run 3").',
      required: false,
    },
    {
      name: 'grant',
      type: 'string',
      description: 'Grant id returned by a previous acquire. For "release" when freeing one specific grant.',
      required: false,
    },
  ],
  executor: async (args: Record<string, unknown>): Promise<string> => {
    const queue = getHardwareQueueProvider();
    if (!queue) {
      return fail(
        'No hardware queue is available in this process — the server registers one at startup; ' +
          'a standalone CLI run has none.',
      );
    }
    const action = String(args.action ?? '').trim();
    const sessionId = getSessionContext()?.sessionId ?? 'anonymous';
    const resource = String(args.resource ?? '').trim();

    try {
      if (action === 'acquire') {
        if (!resource) return fail('`resource` is required for acquire (e.g. "gpu").');
        const slots = Math.max(1, Math.floor(Number(args.slots ?? 1) || 1));
        const timeoutSeconds = Math.min(
          MAX_TIMEOUT_SECONDS,
          Math.max(1, Math.floor(Number(args.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS) || DEFAULT_TIMEOUT_SECONDS)),
        );
        try {
          const grant = await queue.acquire(sessionId, resource, {
            slots,
            timeoutMs: timeoutSeconds * 1000,
            label: args.label ? String(args.label) : undefined,
          });
          return JSON.stringify({
            ok: true,
            grant,
            queue: queue.status(resource)[0],
          });
        } catch (err) {
          if (err instanceof Error && err.name === 'HardwareQueueTimeoutError') {
            const timeout = err as Error & { position?: number; waitingMs?: number };
            return JSON.stringify({
              ok: false,
              error: err.message,
              stillQueued: true,
              position: timeout.position,
              queue: queue.status(resource)[0],
            });
          }
          throw err;
        }
      }

      if (action === 'release') {
        const grantId = String(args.grant ?? '').trim();
        if (grantId) {
          const ok = queue.release(grantId);
          return JSON.stringify({ ok, released: ok ? 1 : 0, ...(ok ? {} : { error: `No active grant '${grantId}'.` }) });
        }
        if (!resource) return fail('`release` needs either a `grant` id or a `resource` (frees every grant this session holds on it).');
        // Free every grant this session holds on the resource.
        const holders = (queue.status(resource)[0]?.holders ?? []).filter((h) => h.sessionId === sessionId);
        let released = 0;
        for (const h of holders) if (queue.release(h.id)) released++;
        return JSON.stringify({ ok: released > 0, released, ...(released === 0 ? { error: `This session holds no grant on '${resource}'.` } : {}) });
      }

      if (action === 'status') {
        const statuses: HardwareQueueStatus[] = queue.status(resource || undefined);
        return JSON.stringify({ ok: true, sessionId, queues: statuses });
      }

      return fail(`Unknown action '${action || '(none)'}'. Use "acquire", "release" or "status".`);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
};

export function createHardwareQueuePlugin(): NativePlugin {
  return {
    name: 'hardware-queue',
    version: '0.1.0',
    description:
      'Shared hardware-resource queue (gpu/cpu/disk) with round-robin fairness across sessions. ' +
      'Tools: hardware_queue (acquire / release / status).',
    abilities: {
      [HARDWARE_QUEUE_ABILITY]: ['hardware_queue'],
    },
    tools: [hardwareQueue],
  };
}
