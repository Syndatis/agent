/**
 * Session launchers: New Chat, Run Workflow, Run Iterated Workflow.
 *
 * Each is a cancellable multi-step QuickPick flow — pressing Escape at any
 * point aborts without creating anything, so every step here returns
 * `undefined` rather than throwing.
 */
import * as vscode from 'vscode';

import type { SyndatisClient } from '../api/client';
import type {
  ConnectionConfig,
  CreateSessionParams,
  PersonaConfig,
  StateGraphConfig,
  WorkflowParameter,
  WorkflowRegistryEntry,
  WorkspaceScope,
} from '../api/types';
import { logError, logInfo } from '../log';
import { resolveProjectDirectory, type ServerLink } from '../server-link';

import { folderScope, pickChatScope, projectDefaultDirectory, type ScopeMemory } from './workspace';

export async function newChat(link: ServerLink, memory: ScopeMemory): Promise<void> {
  const client = await link.requireClient();
  if (!client) return;

  const [personas, allConnections, defaultConnectionId] = await Promise.all([
    client.getPersonas().catch(() => []),
    client.getConnections(),
    client.getDefaultConnectionId().catch(() => null),
  ]);
  // A deactivated connection (out of credit, say) is not offered.
  const connections = allConnections.filter((c) => c.active !== false);

  if (connections.length === 0) {
    const pick = await vscode.window.showWarningMessage(
      'No connections are configured on this Syndatis server.',
      'New Connection',
    );
    if (pick) await vscode.commands.executeCommand('syndatis.connection.create');
    return;
  }

  // The persona is carried WHOLE rather than as a handful of copied
  // fields. An earlier version copied just `mcpServers`, silently dropping
  // nativePlugins and workflows — a Coder++ chat came up with nothing but
  // its browser tools. Passing the object makes that class of omission
  // impossible.
  type Source =
    | { kind: 'persona'; persona: PersonaConfig }
    | { kind: 'connection'; id: string; name: string };

  // Deliberately no QuickPickItemKind.Separator between the two groups:
  // when the list is filtered, Theia can leave a separator row focused, and
  // confirming it yields an item with no payload — which reads as a silent
  // cancellation. The `$(person)` / `$(plug)` icons carry the distinction.
  const items: Array<vscode.QuickPickItem & { source: Source }> = [];

  for (const persona of personas) {
    // A persona may deliberately omit connectionId so it tracks the
    // server's starred default; the server resolves that for us.
    items.push({
      label: `$(person) ${persona.name}`,
      description: persona.model ?? undefined,
      detail: persona.description,
      source: { kind: 'persona', persona },
    });
  }

  for (const conn of connections) {
    items.push({
      label: `$(plug) ${conn.name}`,
      description: [conn.provider, conn.model].filter(Boolean).join(' · '),
      detail: conn.id === defaultConnectionId ? 'Default connection' : undefined,
      source: { kind: 'connection', id: conn.id, name: conn.name },
    });
  }

  const chosen = await vscode.window.showQuickPick(items, {
    title: 'New chat',
    placeHolder: 'Start from a persona, or pick a connection directly',
    matchOnDescription: true,
    matchOnDetail: true,
  });
  logInfo(`New chat: picked ${chosen ? JSON.stringify(chosen.label) : '(cancelled)'}.`);
  if (!chosen?.source) return;

  // The body of work this chat is filed under, and the knowledge scope every
  // tool call in it will read and write. Distinct from projectDirectory
  // below: a directory is not a project.
  const scope = await pickChatScope(client, memory);
  if (!scope) return;
  await memory.remember(scope);
  const projectDirectory = (await projectDefaultDirectory(client, scope.projectId)) ?? resolveProjectDirectory();

  let params: CreateSessionParams;

  if (chosen.source.kind === 'persona') {
    const { persona } = chosen.source;
    // A persona stores its prompt in a separate file more often than
    // inline, so ask the server to resolve it rather than reading the
    // field directly.
    const systemPrompt =
      persona.systemPrompt?.trim() ||
      (await client.getPersonaPrompt(persona.id).catch(() => '')) ||
      undefined;
    params = chatParamsFromPersona(persona, {
      systemPrompt,
      projectDirectory,
      scope,
    });
    logInfo(
      `New chat from persona '${persona.id}': ` +
        `${params.mcpServers?.length ?? 0} MCP, ` +
        `${params.nativePlugins?.length ?? 0} plugin(s), ` +
        `${params.workflows?.length ?? 0} workflow tool(s).`,
    );
  } else {
    const tools = await pickTools(client);
    if (tools === undefined) return;
    logInfo(`New chat: tools -> ${JSON.stringify(tools)}.`);
    params = {
      type: 'chat',
      connectionId: chosen.source.id,
      projectDirectory,
      projectId: scope.projectId,
      taskId: scope.taskId,
      ...(tools.mcpServers.length > 0 ? { mcpServers: tools.mcpServers } : {}),
      ...(tools.nativePlugins.length > 0 ? { nativePlugins: tools.nativePlugins } : {}),
      ...descriptiveModeOptOut(),
    };
  }

  await createAndOpen(client, params, 'Starting chat…');
}

export async function runWorkflow(
  link: ServerLink,
  opts: { iterative: boolean },
): Promise<void> {
  const client = await link.requireClient();
  if (!client) return;

  const all = await client.listWorkflows();
  const candidates = opts.iterative
    ? all.filter((w) => w.config.iterative === true)
    : all.filter((w) => w.config.iterative !== true);

  if (candidates.length === 0) {
    vscode.window.showWarningMessage(
      opts.iterative
        ? 'No iterative workflows are registered. Mark a workflow `"iterative": true` to drive it turn by turn.'
        : 'No workflows are registered on this Syndatis server.',
    );
    return;
  }

  const chosen = await vscode.window.showQuickPick(
    candidates.map((entry) => ({
      label: `$(${opts.iterative ? 'sync' : 'play'}) ${entry.config.name || entry.id}`,
      description: entry.id,
      detail: entry.config.description,
      entry,
    })),
    {
      title: opts.iterative ? 'Run iterated workflow' : 'Run workflow',
      placeHolder: 'Pick a workflow',
      matchOnDescription: true,
      matchOnDetail: true,
    },
  );
  if (!chosen) return;

  const params = await collectWorkflowParams(client, chosen.entry);
  if (params === undefined) return;

  const create: CreateSessionParams = {
    type: 'workflow',
    workflowId: chosen.entry.id,
    params,
    title: chosen.entry.config.name || chosen.entry.id,
    logToFile: vscode.workspace.getConfiguration('syndatis').get<boolean>('logToFile') ?? true,
  };
  if (opts.iterative) create.iterative = true;
  // Filed under the project whose directory this editor has open, if exactly one is.
  const scope = await folderScope(client);
  if (scope) Object.assign(create, scope);
  // Only send the opt-OUT. The server already defaults this on and lets a
  // workflow decline via `descriptiveModeDefault: false`; an explicit value
  // from us outranks that, so sending `true` unconditionally would trample a
  // workflow's own choice. Sending nothing lets both defaults apply.
  if (vscode.workspace.getConfiguration('syndatis').get<boolean>('descriptiveMode') === false) {
    create.descriptiveMode = false;
  }

  await createAndOpen(client, create, 'Starting workflow…');
}

// ---- shared steps ----

async function createAndOpen(
  client: SyndatisClient,
  params: CreateSessionParams,
  progressTitle: string,
): Promise<void> {
  try {
    logInfo(`Creating session: ${JSON.stringify(params)}`);
    const sessionId = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: progressTitle },
      () => client.createSession(params),
    );
    // Route through the setting-aware opener (default: the Chat side panel;
    // 'editor' opens a tab) rather than always spawning an editor window.
    await vscode.commands.executeCommand('syndatis.openSession', sessionId);
    await vscode.commands.executeCommand('syndatis.refresh');
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    logError('Failed to create session', err);
    vscode.window.showErrorMessage(`Syndatis: could not start the session — ${detail}`);
  }
}

/**
 * Everything a persona contributes to a new chat, in one place.
 *
 * Pure so it can be tested: the launcher's job is to pick a persona, and
 * getting this mapping wrong means a chat that looks right and has none of
 * its tools. Empty collections are omitted rather than sent as `[]`, which
 * keeps the created session's agentConfig clean.
 */
/**
 * The `descriptiveMode` opt-out to spread into a create payload.
 *
 * Only ever the opt-OUT. The server defaults narration on and lets a workflow
 * decline via `descriptiveModeDefault: false`; an explicit value from us
 * outranks that, so sending `true` unconditionally would trample a workflow's
 * own choice. Sending nothing lets both defaults apply.
 */
function descriptiveModeOptOut(): { descriptiveMode?: false } {
  return vscode.workspace.getConfiguration('syndatis').get<boolean>('descriptiveMode') === false
    ? { descriptiveMode: false }
    : {};
}

export function chatParamsFromPersona(
  persona: PersonaConfig,
  opts: {
    systemPrompt?: string;
    projectDirectory?: string;
    /** The project/task the chat is filed under; omitted means General/Default. */
    scope?: WorkspaceScope;
  } = {},
): Extract<CreateSessionParams, { type: 'chat' }> {
  const workflows = (persona.workflows ?? []).filter((w) => w?.workflowId);
  return {
    type: 'chat',
    // Omitted when the persona pins no connection (or pins a blank one, the
    // convention the shipped definitions use) so the server falls back to
    // its starred default.
    connectionId: persona.connectionId?.trim() || undefined,
    personaId: persona.id,
    title: persona.name,
    ...(opts.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
    ...(opts.projectDirectory ? { projectDirectory: opts.projectDirectory } : {}),
    ...(opts.scope ? { projectId: opts.scope.projectId, taskId: opts.scope.taskId } : {}),
    ...(persona.mcpServers?.length ? { mcpServers: persona.mcpServers } : {}),
    ...(persona.nativePlugins?.length ? { nativePlugins: persona.nativePlugins } : {}),
    ...(workflows.length > 0 ? { workflows } : {}),
    ...descriptiveModeOptOut(),
  };
}

/**
 * Tool selection for a chat started from a bare connection.
 *
 * Native plugins and MCP servers are offered in ONE list rather than two
 * steps: without plugins such a chat has no file or shell access at all,
 * so making them an easily-skipped extra prompt was a trap.
 */
async function pickTools(
  client: SyndatisClient,
): Promise<{ nativePlugins: string[]; mcpServers: string[] } | undefined> {
  const [plugins, servers] = await Promise.all([
    client.getNativePlugins().catch(() => []),
    client.getMcpServers().catch(() => []),
  ]);
  if (plugins.length === 0 && servers.length === 0) {
    return { nativePlugins: [], mcpServers: [] };
  }

  type ToolItem = vscode.QuickPickItem & { name: string; toolKind: 'plugin' | 'mcp' };
  const items: ToolItem[] = [
    ...plugins.map((p) => ({
      label: `$(package) ${p.name}`,
      description: p.tools.map((t) => t.name).join(', '),
      name: p.name,
      toolKind: 'plugin' as const,
    })),
    ...servers.map((s) => ({
      label: `$(server-process) ${s.name}`,
      description: `MCP · ${s.type ?? s.command}`,
      name: s.name,
      toolKind: 'mcp' as const,
    })),
  ];

  const gate = await vscode.window.showQuickPick(
    [
      { label: `$(tools) Choose from ${items.length}…`, pick: 'choose' as const },
      { label: '$(circle-slash) No tools', pick: 'none' as const },
    ],
    { title: 'Tools', placeHolder: 'Which tools should this chat have?' },
  );
  if (!gate) return undefined;
  if (gate.pick === 'none') return { nativePlugins: [], mcpServers: [] };

  const picked = await vscode.window.showQuickPick(items, {
    title: 'Tools',
    placeHolder: 'Tick the native plugins and MCP servers this chat may use',
    canPickMany: true,
    matchOnDescription: true,
  });
  // Past the gate, an empty result means "none ticked" rather than
  // "abandon the flow" — the two editors disagree about what an empty
  // canPickMany confirmation means.
  const chosen = picked ?? [];
  return {
    nativePlugins: chosen.filter((i) => i.toolKind === 'plugin').map((i) => i.name),
    mcpServers: chosen.filter((i) => i.toolKind === 'mcp').map((i) => i.name),
  };
}

/**
 * Walk a workflow's declared `inputParameters`, seeded from its saved
 * `defaultParams`. Returns undefined if the user cancels a step.
 */
async function collectWorkflowParams(
  client: SyndatisClient,
  entry: WorkflowRegistryEntry,
): Promise<Record<string, unknown> | undefined> {
  const config: StateGraphConfig = entry.config;
  const declared = config.inputParameters ?? [];
  const values: Record<string, unknown> = { ...(config.defaultParams ?? {}) };

  // Cached so a workflow with several `connection` params only fetches once.
  let connections: ConnectionConfig[] | undefined;

  for (const param of declared) {
    const seeded = values[param.name] ?? param.defaultValue;
    const collected = await collectOne(param, seeded, async () => {
      connections ??= (await client.getConnections().catch(() => [])).filter((c) => c.active !== false);
      return connections;
    });
    if (collected === CANCELLED) return undefined;
    if (collected !== undefined) values[param.name] = collected;
    else delete values[param.name];
  }

  return values;
}

const CANCELLED = Symbol('cancelled');

async function collectOne(
  param: WorkflowParameter,
  seeded: unknown,
  loadConnections: () => Promise<ConnectionConfig[]>,
): Promise<unknown | typeof CANCELLED> {
  const title = param.label || param.name;
  const prompt = param.description ?? `Value for "${param.name}"`;

  if (param.enum && param.enum.length > 0) {
    const picked = await vscode.window.showQuickPick(
      param.enum.map((v) => ({
        label: String(v),
        description: String(v) === String(seeded) ? 'current' : undefined,
        value: v,
      })),
      { title, placeHolder: prompt },
    );
    return picked ? picked.value : CANCELLED;
  }

  switch (param.type) {
    case 'boolean': {
      const picked = await vscode.window.showQuickPick(
        [
          { label: 'true', value: true },
          { label: 'false', value: false },
        ],
        { title, placeHolder: prompt },
      );
      return picked ? picked.value : CANCELLED;
    }

    case 'connection': {
      const connections = await loadConnections();
      if (connections.length === 0) return CANCELLED;
      const picked = await vscode.window.showQuickPick(
        connections.map((c) => ({
          label: c.name,
          description: [c.provider, c.model].filter(Boolean).join(' · '),
          detail: c.id === seeded ? 'current' : undefined,
          id: c.id,
        })),
        { title, placeHolder: prompt },
      );
      return picked ? picked.id : CANCELLED;
    }

    case 'projectDirectory': {
      const fallback = typeof seeded === 'string' && seeded ? seeded : resolveProjectDirectory();
      const action = await vscode.window.showQuickPick(
        [
          ...(fallback ? [{ label: `$(check) ${fallback}`, action: 'use' as const }] : []),
          { label: '$(folder-opened) Browse…', action: 'browse' as const },
        ],
        { title, placeHolder: prompt },
      );
      if (!action) return CANCELLED;
      if (action.action === 'use') return fallback;
      const picked = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: 'Use folder',
        defaultUri: fallback ? vscode.Uri.file(fallback) : undefined,
      });
      return picked?.[0] ? picked[0].fsPath : CANCELLED;
    }

    case 'number': {
      const raw = await vscode.window.showInputBox({
        title,
        prompt,
        value: seeded != null ? String(seeded) : '',
        placeHolder: param.placeholder,
        ignoreFocusOut: true,
        validateInput: (v) => {
          if (!v.trim()) return param.required ? 'A value is required.' : undefined;
          return Number.isFinite(Number(v)) ? undefined : 'Must be a number.';
        },
      });
      if (raw === undefined) return CANCELLED;
      return raw.trim() ? Number(raw) : undefined;
    }

    case 'object':
    case 'array': {
      const raw = await vscode.window.showInputBox({
        title,
        prompt: `${prompt} (JSON)`,
        value: seeded != null ? JSON.stringify(seeded) : param.type === 'array' ? '[]' : '{}',
        ignoreFocusOut: true,
        validateInput: (v) => {
          if (!v.trim()) return param.required ? 'A value is required.' : undefined;
          try {
            JSON.parse(v);
            return undefined;
          } catch {
            return 'Must be valid JSON.';
          }
        },
      });
      if (raw === undefined) return CANCELLED;
      return raw.trim() ? JSON.parse(raw) : undefined;
    }

    default: {
      const raw = await vscode.window.showInputBox({
        title,
        prompt,
        value: seeded != null ? String(seeded) : '',
        placeHolder: param.placeholder,
        ignoreFocusOut: true,
        validateInput: (v) =>
          param.required && !v.trim() ? 'A value is required.' : undefined,
      });
      if (raw === undefined) return CANCELLED;
      return raw;
    }
  }
}
