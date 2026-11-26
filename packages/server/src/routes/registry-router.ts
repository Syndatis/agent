import type { NextFunction, Request, Response, Router } from 'express';

import { badRequest, errorStatus, HttpError, notFound } from '../server/http-error.js';

/** A 4xx whose body carries more than the message (a workflow's validation issues). */
export class RegistryRefusal extends HttpError {
  constructor(status: number, message: string, readonly details: Record<string, unknown>) {
    super(status, message);
  }
}

type Body = Record<string, unknown>;

/**
 * The routes every registry (connections, personas, MCP servers, workflows)
 * shares. Each callback returns the response body; `get`, `update` and
 * `duplicate` return null, and `remove` false, for an entry that does not
 * exist. Routes of a registry's own (`/test`, `/default`, `/validate`, …)
 * stay in its file: one that would read as an id goes on before these.
 */
export interface RegistryRoutes {
  /** What an entry is called in messages: "Connection", "MCP server". */
  noun: string;
  list: (req: Request) => Promise<unknown>;
  create: (body: Body) => Promise<unknown>;
  get: (id: string) => Promise<unknown | null>;
  update: (id: string, body: Body) => Promise<unknown | null>;
  remove: (id: string) => Promise<boolean>;
  duplicate?: (id: string, newName: unknown) => Promise<unknown | null>;
  importJson?: (json: string) => Promise<unknown>;
  exportJson?: (id: string) => Promise<string>;
}

function objectBody(req: Request, what: string): Body {
  const body: unknown = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest(`${what} is required and must be an object.`);
  return body as Body;
}

/**
 * Answers a caller's mistake here, with its status and message, and passes
 * a server fault on to the last error handler. Core's registry services
 * throw a caller's mistake with its status.
 */
export function handle(work: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await work(req, res);
    } catch (err) {
      const status = errorStatus(err);
      if (status === undefined || status >= 500 || !(err instanceof Error)) {
        next(err);
        return;
      }
      res.status(status).json({ error: err.message, ...(err instanceof RegistryRefusal ? err.details : {}) });
    }
  };
}

export function mountRegistryRoutes(router: Router, routes: RegistryRoutes): void {
  const missing = (id: string) => notFound(`${routes.noun} '${id}' not found.`);
  const id = (req: Request): string => String(req.params.id);

  if (routes.importJson) {
    const importJson = routes.importJson;
    router.post('/import', handle(async (req, res) => {
      const { json } = (req.body ?? {}) as { json?: unknown };
      if (!json || typeof json !== 'string') throw badRequest('Request body must be { json: string }.');
      res.status(201).json(await importJson(json));
    }));
  }

  router.get('/', handle(async (req, res) => {
    res.status(200).json(await routes.list(req));
  }));

  router.post('/', handle(async (req, res) => {
    res.status(201).json(await routes.create(objectBody(req, `${routes.noun} data`)));
  }));

  if (routes.exportJson) {
    const exportJson = routes.exportJson;
    router.get('/:id/export', handle(async (req, res) => {
      res.status(200).json({ json: await exportJson(id(req)) });
    }));
  }

  if (routes.duplicate) {
    const duplicate = routes.duplicate;
    router.post('/:id/duplicate', handle(async (req, res) => {
      const copy = await duplicate(id(req), (req.body ?? {}).newName);
      if (!copy) throw missing(id(req));
      res.status(201).json(copy);
    }));
  }

  router.get('/:id', handle(async (req, res) => {
    const entry = await routes.get(id(req));
    if (!entry) throw missing(id(req));
    res.status(200).json(entry);
  }));

  router.put('/:id', handle(async (req, res) => {
    const updated = await routes.update(id(req), objectBody(req, 'Updates body'));
    if (!updated) throw missing(id(req));
    res.status(200).json(updated);
  }));

  router.delete('/:id', handle(async (req, res) => {
    if (!(await routes.remove(id(req)))) throw missing(id(req));
    res.status(204).end();
  }));
}
