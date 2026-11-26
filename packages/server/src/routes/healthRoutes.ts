import { Router } from 'express';

import { bootIdentity } from '../server/boot.js';
import type { TodoService } from '../services/TodoService.js';

export interface HealthPayload {
  status: 'ok';
  bootId: string;
  /** The boot this server replaced when it restarted itself, so a client that knew that one follows it. */
  previousBootId?: string;
  pid: number;
  startedAt: string;
  uptimeSeconds: number;
  version: string;
  host: string;
  port: number;
  /** True when the process was launched with a SIDECAR_AUTH_TOKEN. */
  managed: boolean;
  /**
   * The TODO store's startup sweep, in numbers only: how many lists are on
   * file, how many have lost their owner, and how many of those were kept on
   * purpose. Absent when the server runs no TODO store or the sweep has not
   * finished. Which lists they are is behind authentication
   * (`GET /api/todos/health`).
   */
  todos?: TodoHealth;
}

export interface TodoHealth {
  sweptAt: string;
  lists: number;
  orphans: number;
  detached: number;
  /** The sweep could not look; the reason is in the log and behind authentication. */
  failed?: true;
}

/** The TODO sweep's counts for the probe: numbers, and no list's address. Undefined until a sweep has finished. */
export function todoHealth(todos: Pick<TodoService, 'orphanReport'> | undefined): TodoHealth | undefined {
  const sweep = todos?.orphanReport();
  if (!sweep) return undefined;
  return {
    sweptAt: sweep.at, lists: sweep.lists, orphans: sweep.orphans.length,
    detached: sweep.orphans.filter((orphan) => orphan.detached).length,
    ...(sweep.error ? { failed: true as const } : {}),
  };
}

export interface HealthRouterOptions {
  host: string;
  port: number;
  version: string;
  /** The TODO sweep's counts, read when asked. */
  todos?: () => TodoHealth | undefined;
}

/**
 * Liveness probe, mounted at /api/health. Deliberately **unauthenticated**:
 * its whole job is to answer "is a server alive on this port, and is it one
 * of ours" for callers that hold no credential yet — the tray server manager
 * deciding whether to spawn one, and the desktop shell deciding whether to
 * adopt an already-running server instead of starting a private sidecar.
 *
 * Everything here is either already observable from outside (the process is
 * listening) or inert (pid, uptime, version). No key, token or path is
 * exposed; `managed` reports only whether a launch token exists, never
 * its value, and `todos` only counts: a list's address names a session or a
 * project, so the addresses stay behind authentication.
 */
export function createHealthRouter(options: HealthRouterOptions): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    const payload: HealthPayload = {
      status: 'ok',
      pid: process.pid,
      ...bootIdentity,
      uptimeSeconds: Math.round(process.uptime()),
      version: options.version,
      host: options.host,
      port: options.port,
      managed: Boolean(process.env.SIDECAR_AUTH_TOKEN),
    };
    try {
      const todos = options.todos?.();
      if (todos) payload.todos = todos;
    } catch { /* the probe answers without it */ }
    res.status(200).json(payload);
  });

  return router;
}
