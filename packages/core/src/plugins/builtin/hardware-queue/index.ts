import type { Tool } from '../../../classes/LLMExecutor.js';
import { getSessionContext } from '../../../lib/session-context.js';
import { getToolAbortSignal } from '../../../lib/tool-abort.js';
import { getToolCallerChain } from '../../../lib/tool-caller.js';
import {
  getHardwareQueueProvider,
  type HardwareGrant,
  type HardwareQueueStatus,
} from '../../../services/hardware-queue.js';
import { hardwareScopeGuard } from '../../../services/hardware-workload.js';
import type { NativePlugin } from '../../types.js';
import { compactFailure as fail } from '../tool-response.js';

/** Ability a workflow state declares to get the queue tools. */
const HARDWARE_QUEUE_ABILITY = 'hardware:queue';

/** Default wait budget for an acquire, in seconds. */
const DEFAULT_TIMEOUT_SECONDS = 900;
const MAX_TIMEOUT_SECONDS = 86_400;

/**
 * Statuses with other sessions' grant ids left out: only the session that
 * took a grant may release it, so no other session needs its id.
 */
function withOwnGrantIds(statuses: HardwareQueueStatus[], sessionId: string): VisibleQueueStatus[] {
  return statuses.map((status) => ({
    ...status,
    holders: status.holders.map((grant) => {
      if (grant.sessionId === sessionId) return grant;
      const { id: _id, ...rest } = grant;
      return rest;
    }),
  }));
}

type VisibleQueueStatus = Omit<HardwareQueueStatus, 'holders'> & { holders: Array<Omit<HardwareGrant, 'id'> & { id?: string }> };

/** The tool's name, wherever it is offered. */
export const HARDWARE_QUEUE_TOOL_NAME = 'hardware_queue';

export interface HardwareQueueToolOptions {
  /**
   * Longest one acquire may wait before answering "still queued". An MCP
   * client gives up on a call it has waited too long for (Codex after 60 s by
   * default) while the queue would keep waiting for it, and a grant that then
   * arrives is held by nobody — so the bridge to Claude Code / Codex caps it.
   */
  maxWaitSeconds?: number;
}

/**
 * The one tool of the plugin. `action` keeps the surface small for the
 * model: acquire blocks until the scheduler grants the resource, release
 * frees a grant (by id, or every grant this session holds on a resource),
 * status reports queue depth without waiting.
 *
 * Offered to every chat, to persona subagents that may run commands, and to
 * Claude Code / Codex delegates through the knowledge bridge, so that two
 * sessions never measure on one GPU at once. A grant is released when the
 * turn or run that took it ends. A registered scope keeps its grants until
 * the scope is empty, including after cancellation or session deletion.
 */
export function createHardwareQueueTool(options: HardwareQueueToolOptions = {}): Tool {
  const maxWait = Math.max(1, Math.min(MAX_TIMEOUT_SECONDS, options.maxWaitSeconds ?? MAX_TIMEOUT_SECONDS));
  const defaultWait = Math.min(DEFAULT_TIMEOUT_SECONDS, maxWait);
  return {
  name: HARDWARE_QUEUE_TOOL_NAME,
  description:
    'Take your turn on a shared machine resource. BEFORE running anything that uses the GPU — a benchmark, ' +
    'a test suite that runs on the GPU, a model run — acquire "gpu" here, and release it the moment that work ends: numbers ' +
    'measured while another session\'s job shares the GPU are worthless, and so are theirs. ' +
    'Work that runs on the CPU only (unit tests, vitest/jsdom suites, type checks, builds) needs no slot: ' +
    'queueing it behind a GPU benchmark only delays it. ' +
    'Work on the NPU (XDNA) has its own queue: acquire "npu" for it, not "gpu". ' +
    'Queue for a shared hardware resource (gpu, cpu, disk, or any named resource) and wait until the ' +
    'scheduler grants it. The queue is shared by every session and grants round-robin ACROSS sessions, ' +
    'so no session hogs a resource: if session A queues tasks 1,2,3 and session B queues 4,5, they run ' +
    '1,4,2,5,3. Actions: "acquire" (blocks until granted — do the work, then "release"; asking again for a ' +
    'resource you or the agent that started you already hold answers at once), "release" ' +
    '(free a grant by id, or every grant you hold on a resource), "status" (queue depth and ' +
    'holders, returns immediately). For work that may outlive this turn, start a paused systemd user scope ' +
    'and pass its name as scope when acquiring each resource. The scope must be named syndatis-hw-<first 16 hex ' +
    'characters of SHA256(session ID)>-<unique-name>.scope, beside the server service with BindsTo and After ' +
    'set to that service. Start hardware work only after acquiring every required resource. Release stops ' +
    'a registered scope and keeps its slots reserved until its cgroup is empty.',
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
      description: `How long to wait for a grant before reporting back (default ${defaultWait}, at most ${maxWait}). On expiry the call returns "still queued" with the position — call again to keep waiting.`,
      required: false,
    },
    {
      name: 'label',
      type: 'string',
      description: 'Free-form label for this request, shown in status output (e.g. "llama-bench run 3").',
      required: false,
    },
    {
      name: 'scope',
      type: 'string',
      description: 'Existing paused systemd user scope to protect for acquire. It must belong to this session and stop with the server service. Reuse the same scope on queued retries.',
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
    const callers = getToolCallerChain();
    const caller = callers[callers.length - 1];

    try {
      if (action === 'acquire') {
        if (!resource) return fail('`resource` is required for acquire (e.g. "gpu").');
        if (args.scope && !getSessionContext()?.sessionId) return fail('A workload scope requires a session context.');
        const slots = Math.max(1, Math.floor(Number(args.slots ?? 1) || 1));
        const timeoutSeconds = Math.min(
          maxWait,
          Math.max(1, Math.floor(Number(args.timeout_seconds ?? defaultWait) || defaultWait)),
        );
        try {
          const grant = await queue.acquire(sessionId, resource, {
            slots,
            timeoutMs: timeoutSeconds * 1000,
            label: args.label ? String(args.label) : undefined,
            signal: getToolAbortSignal(),
            releaseGuard: args.scope ? hardwareScopeGuard(sessionId, String(args.scope)) : undefined,
            holders: callers,
          });
          const { reused, ...shown } = grant;
          const note = reused
            ? `You already held this grant (since ${grant.acquiredAt}); it is still yours. Release it once, when this work ends.`
            : grant.nestedIn
              ? `An agent you run under holds '${resource}' (grant ${grant.nestedIn}), so this grant shares its slot. Release it when your work ends; the outer grant stays held.`
              : undefined;
          return JSON.stringify({
            ok: true,
            grant: shown,
            ...(note ? { note } : {}),
            queue: withOwnGrantIds(queue.status(resource), sessionId)[0],
          });
        } catch (err) {
          if (err instanceof Error && err.name === 'HardwareQueueTimeoutError') {
            const timeout = err as Error & { position?: number; waitingMs?: number };
            return JSON.stringify({
              ok: false,
              error: err.message,
              stillQueued: true,
              position: timeout.position,
              queue: withOwnGrantIds(queue.status(resource), sessionId)[0],
            });
          }
          throw err;
        }
      }

      if (action === 'release') {
        const grantId = String(args.grant ?? '').trim();
        if (grantId) {
          const grant = queue.getGrant(grantId);
          if (grant && grant.sessionId !== sessionId) {
            return fail(`Grant '${grantId}' belongs to another session; only the session that acquired it can release it.`, { released: 0 });
          }
          const ok = queue.release(grantId);
          if (!ok && grant && queue.getGrant(grantId)?.releasePending) {
            return JSON.stringify({ ok: true, released: 0, releasePending: true, grant: queue.getGrant(grantId) });
          }
          return JSON.stringify({ ok, released: ok ? 1 : 0, ...(ok ? {} : { error: `No active grant '${grantId}'.` }) });
        }
        if (!resource) return fail('`release` needs either a `grant` id or a `resource` (frees every grant this session holds on it).');
        // Free every grant this session holds on the resource, except one a
        // parallel branch holds: its work is still running on the resource.
        const holders = (queue.status(resource)[0]?.holders ?? []).filter((h) => h.sessionId === sessionId
          && (!caller || !h.holder || h.holder === caller || h.holderChain?.includes(caller) === true));
        let released = 0;
        let pending = 0;
        for (const h of holders) {
          if (queue.release(h.id)) released++;
          else if (queue.getGrant(h.id)?.releasePending) pending++;
        }
        return JSON.stringify({ ok: released + pending > 0, released, ...(pending ? { releasePending: true, pending } : {}), ...(released + pending === 0 ? { error: `This session holds no grant on '${resource}'.` } : {}) });
      }

      if (action === 'status') {
        const statuses = withOwnGrantIds(queue.status(resource || undefined), sessionId);
        return JSON.stringify({ ok: true, sessionId, queues: statuses });
      }

      return fail(`Unknown action '${action || '(none)'}'. Use "acquire", "release" or "status".`);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
};
}

export function createHardwareQueuePlugin(): NativePlugin {
  return {
    name: 'hardware-queue',
    version: '0.1.0',
    description:
      'Shared hardware-resource queue (gpu/cpu/disk) with round-robin fairness across sessions. ' +
      'Tools: hardware_queue (acquire / release / status).',
    abilities: {
      [HARDWARE_QUEUE_ABILITY]: [HARDWARE_QUEUE_TOOL_NAME],
    },
    tools: [createHardwareQueueTool()],
  };
}
