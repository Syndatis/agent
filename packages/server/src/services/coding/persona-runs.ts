import { randomUUID } from 'node:crypto';

import { listSpawnablePersonas, runPersonaSubagent, type SubagentResult } from '@syndatis-agent/core/agents/persona-subagent';
import type { SubagentEvent, SubagentHost } from '@syndatis-agent/core/lib/subagent-host';
import { runWithToolAbortSignal } from '@syndatis-agent/core/lib/tool-abort';
import { runWithToolPermissionGate } from '@syndatis-agent/core/lib/tool-permissions';
import { ConnectionService } from '@syndatis-agent/core/services';
import { PersonaService } from '@syndatis-agent/core/services/PersonaService';
import { isConnectionActive, isTextConnection, type ConnectionConfig } from '@syndatis-agent/core/types/connection';

import type { CodingSession } from '../../sessions/CodingSession.js';

import type { PersonaAccess, PersonaConnectionInfo, PersonaDelegator, PersonaRunState, PersonaStart } from './persona-delegation.js';

/** How many persona runs one coding session may have working at once. */
export const MAX_RUNNING_PERSONA_RUNS = 3;
/** How long a finished run's result is kept for a caller that has not waited for it. */
const SETTLED_RUN_KEEP_MS = 30 * 60_000;
/** How long persona_stop waits for the run to wind down before answering. */
const STOP_GRACE_MS = 10_000;

export interface PersonaRunsHost {
  /** The Claude Code, Codex, Antigravity or Mistral Agents session with this id; null for anything else. */
  parent(id: string): Promise<CodingSession | null>;
}

interface PersonaRun {
  parentId: string;
  persona: string;
  personaName: string;
  connectionId?: string;
  /** What the connection is called, as start and wait name it. */
  connectionName?: string;
  access: PersonaAccess;
  startedAt: number;
  /** What the run (and any persona it started) registered to be told when the caller stops. */
  cancels: Set<() => void>;
  /** Stops the run, and every persona it started, whoever asked: the caller stopping, persona_stop, a shutdown. */
  cancelAll(): void;
  lastMessage?: string;
  stopped: boolean;
  settled: boolean;
  result?: SubagentResult;
  completion: Promise<SubagentResult>;
}

/** Resolves after `ms`, or as soon as `signal` aborts; never rejects. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** The connection as a picker names it: never its key or address. */
function describe(connection: ConnectionConfig, isDefault: boolean): PersonaConnectionInfo {
  return {
    id: connection.id, name: connection.name || connection.id, provider: connection.provider,
    ...(connection.model ? { model: connection.model } : {}),
    ...(isDefault ? { default: true } : {}),
  };
}

/**
 * The persona runs a Claude Code, Codex, Antigravity or Mistral Agents session
 * has started with persona_start: `run_subagent` for sessions that are not
 * native chats. A run is part of the calling session, not a session of its own:
 * its steps are a box in the caller's transcript (`relaySubagent`), it works in
 * the caller's TODO, it stops with the caller, and its tool calls pass the
 * native permission gate (the CLI's own permission system never sees them).
 * Runs live in memory: a server restart ends them.
 */
export class PersonaRuns implements PersonaDelegator {
  private readonly runs = new Map<string, PersonaRun>();

  constructor(private readonly host: PersonaRunsHost) {}

  async list(): Promise<{ personas: Awaited<ReturnType<typeof listSpawnablePersonas>>; connections: PersonaConnectionInfo[] }> {
    const [personas, connections, defaultId] = await Promise.all([
      listSpawnablePersonas(undefined),
      ConnectionService.listConnections(),
      ConnectionService.getDefaultExecutorConnectionId().catch(() => undefined),
    ]);
    const usable = (connections as ConnectionConfig[]).filter((c) => isTextConnection(c) && isConnectionActive(c));
    return { personas, connections: usable.map((c) => describe(c, c.id === defaultId)) };
  }

  async start(parentId: string, req: PersonaStart): Promise<Awaited<ReturnType<PersonaDelegator['start']>>> {
    const parent = await this.host.parent(parentId);
    if (!parent) return { ok: false, error: 'Only a Claude Code, Codex, Antigravity or Mistral Agents session can start a persona with this tool.' };

    const persona = await PersonaService.getPersona(req.persona).catch(() => null);
    if (!persona) {
      const available = (await listSpawnablePersonas(undefined).catch(() => [])).map((entry) => entry.id);
      return { ok: false, error: `No persona with id '${req.persona}'.${available.length ? ` Available: ${available.join(', ')}.` : ''}` };
    }

    // The connection it will run on, checked now: a run that cannot start should say so here, not in its report.
    let connection: ConnectionConfig | null;
    if (req.connection) {
      const all = (await ConnectionService.listConnections()) as ConnectionConfig[];
      const wanted = req.connection.toLowerCase();
      connection = all.find((c) => c.id === req.connection) ?? all.find((c) => (c.name ?? '').toLowerCase() === wanted) ?? null;
      if (!connection) return { ok: false, error: `No connection '${req.connection}'. list_personas names the ones a persona can run on.` };
      if (!isTextConnection(connection)) {
        return { ok: false, error: `Connection '${connection.name || connection.id}' runs a coding CLI, not a model: a persona needs a native connection (list_personas names them).` };
      }
      if (!(await ConnectionService.canRun(connection))) return { ok: false, error: `Connection '${connection.name || connection.id}' is deactivated.` };
    } else {
      const ownId = persona.connectionId?.trim() || (await ConnectionService.getDefaultExecutorConnectionId().catch(() => undefined));
      connection = ownId ? ((await ConnectionService.getConnection(ownId).catch(() => null)) as ConnectionConfig | null) : null;
      // A persona pinned to a deactivated or CLI connection runs on the default one, as run_subagent does.
      if (connection && (!isTextConnection(connection) || !(await ConnectionService.canRun(connection)))) {
        const fallbackId = await ConnectionService.getDefaultExecutorConnectionId().catch(() => undefined);
        connection = fallbackId ? ((await ConnectionService.getConnection(fallbackId).catch(() => null)) as ConnectionConfig | null) : null;
      }
      if (!connection) return { ok: false, error: `Persona '${req.persona}' has no connection and no default native connection is configured.` };
    }

    // Checked and taken in one synchronous step, so starts at once cannot all pass.
    const mine = [...this.runs.values()].filter((run) => run.parentId === parentId && !run.settled);
    if (mine.length >= MAX_RUNNING_PERSONA_RUNS) {
      return { ok: false, error: `${mine.length} persona runs you started are still running, the most at once; wait for one with persona_wait `
        + '(or stop one with persona_stop) first.' };
    }
    // A connection that declares no maxParallel allows one request at a time.
    const width = typeof connection.maxParallel === 'number' && connection.maxParallel > 0 ? connection.maxParallel : 1;
    const onConnection = mine.filter((run) => run.connectionId === connection!.id).length;
    if (onConnection >= width) {
      return { ok: false, error: `Connection '${connection.name || connection.id}' allows ${width} request${width === 1 ? '' : 's'} at a time and ${onConnection} `
        + `persona run${onConnection === 1 ? '' : 's'} of yours already use it: wait for one with persona_wait, or name another connection.` };
    }

    const workingDirectory = req.directory ?? parent.params.projectDirectory;
    const runId = randomUUID();
    const controller = new AbortController();
    let finish!: (result: SubagentResult) => void;
    const completion = new Promise<SubagentResult>((resolve) => { finish = resolve; });
    const run: PersonaRun = {
      parentId, persona: persona.id, personaName: persona.name, connectionId: connection.id, connectionName: connection.name || connection.id, access: req.access,
      startedAt: Date.now(), cancels: new Set(), stopped: false, settled: false, completion,
      cancelAll: () => {
        for (const cancel of [...run.cancels]) {
          try { cancel(); } catch { /* one canceller's failure must not stop the others */ }
        }
        controller.abort(new Error('The persona run was stopped.'));
      },
    };
    this.runs.set(runId, run);

    const readOnly = req.access === 'read-only';
    const host: SubagentHost = {
      emit: (event: SubagentEvent) => {
        if (event.kind === 'message' && event.runId === runId && event.content.trim()) run.lastMessage = event.content;
        parent.relaySubagent(event);
      },
      // The calling agent is the orchestrator here, so any persona may be started: no list to enforce.
      registerCancel: (cancel) => { run.cancels.add(cancel); return () => run.cancels.delete(cancel); },
      ...(readOnly ? { readOnly: true } : {}),
    };

    const unregisterInterrupt = parent.onInterrupt(run.cancelAll);
    const releaseApprovals = parent.holdNativeApprovals();
    void (async (): Promise<SubagentResult> => {
      try {
        // Its own abort signal, so it does not hang off the MCP request that started it (which has long since been answered).
        return await runWithToolAbortSignal(controller.signal, () => runWithToolPermissionGate(parent.nativeToolGate(), () => runPersonaSubagent({
          personaId: persona.id, runId, instruction: req.instruction, workingDirectory, host,
          connectionId: connection!.id,
          ...(req.title ? { description: req.title } : {}),
          ...(readOnly ? { readOnly: true } : {}),
          ...(req.guidelinesNote ? { guidelinesNote: req.guidelinesNote } : {}),
          ...(req.todo ? { todo: req.todo } : {}),
        })));
      } catch (err) {
        return { ok: false, persona: persona.id, error: err instanceof Error ? err.message : String(err), turns: 0 };
      } finally {
        unregisterInterrupt();
        releaseApprovals();
      }
    })().then((result) => {
      run.result = result;
      run.settled = true;
      finish(result);
      // A caller that never waits must not keep the report in memory for good.
      const forget = setTimeout(() => { if (this.runs.get(runId) === run) this.runs.delete(runId); }, SETTLED_RUN_KEEP_MS);
      forget.unref?.();
    });

    return { ok: true, runId, persona: persona.id, personaName: persona.name, connection: connection.name || connection.id };
  }

  async wait(parentId: string, runId: string, ms: number, signal?: AbortSignal): Promise<PersonaRunState> {
    const run = this.runs.get(runId);
    if (!run || run.parentId !== parentId) return { state: 'unknown' };
    if (!run.settled) await Promise.race([run.completion, pause(ms, signal)]);
    const named = { persona: run.persona, personaName: run.personaName, access: run.access, ...(run.connectionName ? { connection: run.connectionName } : {}) };
    if (!run.settled || !run.result) {
      return { state: 'running', ...named, elapsedMs: Date.now() - run.startedAt, ...(run.lastMessage ? { lastMessage: run.lastMessage } : {}) };
    }
    const { result } = run;
    return {
      state: 'finished', ...named, status: run.stopped ? 'stopped' : result.ok ? 'finished' : 'failed',
      result: result.ok
        ? { ok: true, report: result.report, turns: result.turns }
        : { ok: false, error: result.error, ...(result.partial ? { partial: result.partial } : {}), turns: result.turns },
    };
  }

  async stop(parentId: string, runId: string): Promise<{ ok: boolean; status?: string; error?: string }> {
    const run = this.runs.get(runId);
    if (!run || run.parentId !== parentId) return { ok: false, error: 'No persona you started has that id.' };
    if (run.settled) return { ok: true, status: 'already finished' };
    run.stopped = true;
    run.cancelAll();
    await Promise.race([run.completion, pause(STOP_GRACE_MS)]);
    return { ok: true, status: run.settled ? 'stopped' : 'stopping' };
  }
}
