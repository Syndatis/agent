import { Router } from 'express';

/** Fixed at module load, so uptime is the process's, not the route's. */
const startedAt = new Date();

export interface HealthPayload {
  status: 'ok';
  pid: number;
  startedAt: string;
  uptimeSeconds: number;
  version: string;
  host: string;
  port: number;
  /** True when the process was launched with a SIDECAR_AUTH_TOKEN. */
  managed: boolean;
}

export interface HealthRouterOptions {
  host: string;
  port: number;
  version: string;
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
 * its value.
 */
export function createHealthRouter(options: HealthRouterOptions): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    const payload: HealthPayload = {
      status: 'ok',
      pid: process.pid,
      startedAt: startedAt.toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      version: options.version,
      host: options.host,
      port: options.port,
      managed: Boolean(process.env.SIDECAR_AUTH_TOKEN),
    };
    res.status(200).json(payload);
  });

  return router;
}
