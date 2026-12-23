import { getWorkspaceRegistry } from '@syndatis-agent/core/services';
import { Router } from 'express';

import { badRequest } from '../server/http-error.js';
import type { MeshService } from '../services/mesh/MeshService.js';

import { requireAuth } from './auth.js';
import { handle } from './registry-router.js';

type Body = Record<string, unknown>;

/** The user's hold on the mesh: connections, what is shared, and asking other instances. API keys go in and never come out. */
export function createMeshRouter(mesh: MeshService): Router {
  const router = Router();
  router.use(requireAuth);
  const body = (value: unknown): Body => (value && typeof value === 'object' && !Array.isArray(value) ? value as Body : {});
  const required = (value: unknown, name: string): string => {
    if (typeof value !== 'string' || !value.trim()) throw badRequest(`\`${name}\` is required.`);
    return value.trim();
  };
  const offset = (value: unknown): number | undefined => {
    const n = Number(value);
    return value !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  };

  router.get('/', handle(async (_req, res) => { res.json(mesh.status()); }));
  router.put('/settings', handle(async (req, res) => { res.json(await mesh.updateSettings(req.body)); }));

  router.post('/peers', handle(async (req, res) => { res.status(201).json(await mesh.addPeer(req.body)); }));
  router.put('/peers/:id', handle(async (req, res) => { res.json(await mesh.updatePeer(String(req.params.id), req.body)); }));
  router.post('/peers/:id/connect', handle(async (req, res) => { res.json(await mesh.reconnectPeer(String(req.params.id))); }));
  router.delete('/peers/:id', handle(async (req, res) => {
    mesh.removePeer(String(req.params.id));
    res.status(204).end();
  }));

  router.put('/nodes/:id', handle(async (req, res) => { res.json(mesh.updateNode(String(req.params.id), body(req.body))); }));
  router.get('/nodes/:id/knowledge', handle(async (req, res) => { res.json(await mesh.catalog(String(req.params.id))); }));

  router.post('/knowledge/query', handle(async (req, res) => {
    const { question, instance, topic, limit } = body(req.body);
    res.json({ answers: await mesh.queryKnowledge({
      question: required(question, 'question'), ...(typeof instance === 'string' && instance ? { instance } : {}),
      ...(typeof topic === 'string' && topic ? { topic } : {}), ...(typeof limit === 'number' ? { limit } : {}),
    }) });
  }));
  router.post('/knowledge/fetch', handle(async (req, res) => {
    const { instance, topic, project, question, limit, projectId } = body(req.body);
    const given = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
    const target = given(projectId);
    if (target && !getWorkspaceRegistry().getProject(target)) throw badRequest(`There is no project '${target}' here.`);
    res.json(await mesh.fetchKnowledge(required(instance, 'instance'), {
      topic: given(topic), project: given(project), question: given(question), ...(typeof limit === 'number' ? { limit } : {}),
    }, target ? { scope: 'project', projectId: target } : { scope: 'global' }));
  }));

  // Commands others run here.
  router.get('/jobs/:id', handle(async (req, res) => { res.json(await mesh.localJob(String(req.params.id), offset(req.query.offset))); }));
  router.post('/jobs/:id/cancel', handle(async (req, res) => { res.json(mesh.cancelLocalJob(String(req.params.id))); }));

  // Commands run there.
  router.post('/nodes/:id/jobs', handle(async (req, res) => {
    const { command, label, resources, files, timeoutSeconds } = body(req.body);
    res.status(201).json(await mesh.startJob(String(req.params.id), {
      command: required(command, 'command'), ...(typeof label === 'string' ? { label } : {}),
      ...(Array.isArray(resources) ? { resources: resources as Array<{ resource: string; slots?: number }> } : {}),
      ...(files && typeof files === 'object' ? { files: files as Record<string, string> } : {}),
      ...(typeof timeoutSeconds === 'number' ? { timeoutSeconds } : {}),
    }));
  }));
  router.get('/nodes/:id/jobs/:job', handle(async (req, res) => {
    const wait = Number(req.query.wait);
    res.json(await mesh.job(String(req.params.id), String(req.params.job), {
      offset: offset(req.query.offset), waitSeconds: Number.isFinite(wait) ? Math.min(30, Math.max(0, wait)) : 0,
    }));
  }));
  router.post('/nodes/:id/jobs/:job/cancel', handle(async (req, res) => {
    res.json(await mesh.cancelJob(String(req.params.id), String(req.params.job)));
  }));
  return router;
}
