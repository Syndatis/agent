/**
 * Starting a Claude Code or Codex session with a request the caller has to
 * fix answers 400 and says what is wrong. A phone that sent a mistyped
 * directory (`/home/dev/syndatis-agenr`) used to get a bare 500, "An
 * internal server error occurred.", from `realpath`'s ENOENT.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';
import express from 'express';
import request from 'supertest';

import { createSessionsRouter } from '../../../src/routes/sessionsRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';
import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { codingRequestProblem, SessionRequestError } from '../../../src/sessions/session-request-error.js';
import { SessionManager } from '../../../src/sessions/SessionManager.js';

let dir: string;
let store: ChatHistoryStore;
let manager: SessionManager;
let registry: WorkspaceRegistry;
let app: express.Express;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'coding-requests-'));
  registry = new WorkspaceRegistry(join(dir, 'workspace.json'));
  registry.ensureDefaults();
  setWorkspaceRegistry(registry);
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
  manager = new SessionManager({ getExecution: async () => undefined } as never, store);
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as any).session = { apiKey: 'test' }; next(); });
  app.use('/api/agent-sessions', createSessionsRouter(manager));
  app.use(errorHandler);
});

afterEach(async () => {
  await manager.shutdown();
  await store.close();
  setWorkspaceRegistry(null);
  vi.restoreAllMocks();
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

const post = (params: Record<string, unknown>) =>
  request(app).post('/api/agent-sessions').send({ type: 'coding', provider: 'codex', projectDirectory: dir, ...params });

test('a directory that is not there answers 400 naming the path', async () => {
  const typo = join(dir, 'syndatis-agenr');
  const response = await post({ projectDirectory: typo }).expect(400);
  expect(response.body.error).toBe(`No directory ${typo} on the server.`);
});

test('a relative path, a file, a path through a file and a missing directory are refused with what is wrong', async () => {
  const file = join(dir, 'notes.txt');
  writeFileSync(file, 'x');
  expect((await post({ projectDirectory: 'devel/project' }).expect(400)).body.error)
    .toBe('The working directory must be an absolute path on the server, not devel/project.');
  expect((await post({ projectDirectory: file }).expect(400)).body.error).toBe(`${file} on the server is a file, not a directory.`);
  expect((await post({ projectDirectory: join(file, 'sub') }).expect(400)).body.error)
    .toBe(`No directory ${join(file, 'sub')} on the server: part of the path is a file.`);
  expect((await post({ projectDirectory: '  ' }).expect(400)).body.error).toBe('A working directory on the server is required (projectDirectory).');
});

test('a directory the server may not open is refused, not a server error', async () => {
  if (process.getuid?.() === 0) return; // root opens everything
  const locked = join(dir, 'locked');
  mkdirSync(join(locked, 'inner'), { recursive: true });
  chmodSync(locked, 0o000);
  try {
    const target = join(locked, 'inner');
    expect((await post({ projectDirectory: target }).expect(400)).body.error).toBe(`The server may not open ${target} (permission denied).`);
  } finally {
    chmodSync(locked, 0o700);
  }
});

test('an unknown provider, a bad access, an unknown project and a task of another project answer 400', async () => {
  registry.createProject({ name: 'Alpha' });
  expect((await post({ provider: 'gemini' }).expect(400)).body.error).toBe("Unknown coding provider 'gemini': use claude-code or codex.");
  expect((await post({ access: 'root' }).expect(400)).body.error).toBe("Invalid access 'root': use read-only or workspace-write.");
  expect((await post({ title: 7 }).expect(400)).body.error).toBe('title must be a string.');
  expect((await post({ projectId: 'no-such-project' }).expect(400)).body.error).toBe("No project 'no-such-project'.");
  expect((await post({ projectId: 'general', taskId: 'alpha:default' }).expect(400)).body.error)
    .toBe("No task 'alpha:default' in project 'general'.");
});

test('a good request still starts the session, and a failure of the server stays a 500', async () => {
  const created = await post({ title: 'Fine' }).expect(201);
  expect(manager.getSession(created.body.sessionId)?.getSnapshot().metadata).toMatchObject({ projectDirectory: dir });

  vi.spyOn(manager, 'createCodingSession').mockRejectedValueOnce(new Error('the history store is gone'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  expect((await post({}).expect(500)).body.error).toBe('An internal server error occurred.');
});

test('createCodingSession raises the refusals as SessionRequestError for its other callers', async () => {
  await expect(manager.createCodingSession({ provider: 'codex', projectDirectory: join(dir, 'gone') }))
    .rejects.toBeInstanceOf(SessionRequestError);
  await expect(manager.createCodingSession({ provider: 'codex', projectDirectory: join(dir, 'gone') }))
    .rejects.toMatchObject({ status: 400 });
});

test('codingRequestProblem names the field', () => {
  expect(codingRequestProblem({ projectDirectory: '/x' })).toBe('A coding provider is required: claude-code or codex.');
  expect(codingRequestProblem({ provider: 'codex' })).toBe('A working directory on the server is required (projectDirectory).');
  expect(codingRequestProblem({ provider: 'claude-code', projectDirectory: '/x', model: 3 })).toBe('model must be a string.');
  expect(codingRequestProblem({ provider: 'claude-code', projectDirectory: '/x', access: 'read-only' })).toBeNull();
});
