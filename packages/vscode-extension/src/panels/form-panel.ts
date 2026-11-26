/**
 * Webview editors for the three configuration objects.
 *
 * One host class serves all three: the shapes differ but the lifecycle
 * (load context → edit → validate → test → save → refresh the tree) is
 * identical, so the variation lives in the `kind` discriminator and is
 * resolved on the webview side.
 */
import * as vscode from 'vscode';

import type { SyndatisClient } from '../api/client';
import {
  ALL_PROVIDERS,
  MODEL_LISTING_PROVIDERS,
  type ConnectionConfig,
  type McpServerConfig,
  type ModelProvider,
  type PersonaConfig,
} from '../api/types';
import { errorText, showError } from '../log';
import type { ServerLink } from '../server-link';
import { describeMcpTest } from '../webview/forms/mcp-fields';

import { renderWebviewDocument } from './webview-document';

export type FormKind = 'connection' | 'persona' | 'mcpServer';
export type FormValue = ConnectionConfig | PersonaConfig | McpServerConfig;

/** A workflow's editable parameter, flattened for the persona form. */
interface WorkflowParamOption {
  name: string;
  type: string;
  label?: string;
  defaultValue?: unknown;
  enum?: (string | number)[];
  description?: string;
  placeholder?: string;
}

interface FormContext {
  providers: readonly string[];
  modelListingProviders: readonly string[];
  connections: Array<{ id: string; name: string; provider: string; model?: string }>;
  mcpServers: string[];
  nativePlugins: string[];
  /** Available workflows a persona can pin, each with its parameters. */
  workflows: Array<{ id: string; params: WorkflowParamOption[] }>;
}

export class FormPanel {
  /** At most one editor per object, keyed `<kind>:<id>` (blank id = new). */
  private static readonly open = new Map<string, FormPanel>();

  private readonly disposables: vscode.Disposable[] = [];

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly link: ServerLink,
    private readonly extensionUri: vscode.Uri,
    private readonly kind: FormKind,
    private readonly mode: 'create' | 'edit',
    private readonly value: Partial<FormValue>,
    private readonly mapKey: string,
    private readonly onSaved: () => void,
  ) {
    FormPanel.open.set(mapKey, this);
    this.panel.webview.html = this.render();
    this.disposables.push(
      this.panel.webview.onDidReceiveMessage((msg) => void this.onMessage(msg)),
    );
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  static async show(opts: {
    link: ServerLink;
    extensionUri: vscode.Uri;
    kind: FormKind;
    /** Existing object to edit; omit to create a new one. */
    value?: FormValue;
    onSaved: () => void;
  }): Promise<void> {
    const client = await opts.link.requireClient();
    if (!client) return;

    const mode = opts.value ? 'edit' : 'create';
    const id = opts.value ? identify(opts.kind, opts.value) : '';
    const mapKey = `${opts.kind}:${id}`;

    const existing = FormPanel.open.get(mapKey);
    if (existing) {
      existing.panel.reveal();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      `syndatis.form.${opts.kind}`,
      formTitle(opts.kind, mode, opts.value),
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(opts.extensionUri, 'dist', 'webview')],
      },
    );
    panel.iconPath = new vscode.ThemeIcon(formIcon(opts.kind));

    new FormPanel(
      panel,
      opts.link,
      opts.extensionUri,
      opts.kind,
      mode,
      opts.value ?? defaultValue(opts.kind),
      mapKey,
      opts.onSaved,
    );
  }

  private async onMessage(msg: unknown): Promise<void> {
    if (typeof msg !== 'object' || msg === null || !('type' in msg)) return;
    const message = msg as { type: string; [k: string]: unknown };
    if (message.type === 'cancel') {
      this.panel.dispose();
      return;
    }
    // The webview has already shown "Saving…" / "Testing…": with the link
    // down, it is told why nothing happened rather than left waiting.
    const client = this.link.client ?? (message.type === 'ready' ? undefined : await this.link.requireClient());
    if (!client) {
      this.refuse(message.type, `not connected to the server (${this.link.current.status})`);
      return;
    }

    switch (message.type) {
      case 'ready':
        this.post({
          type: 'init',
          kind: this.kind,
          mode: this.mode,
          value: this.value,
          context: await this.loadContext(client),
        });
        return;

      case 'save':
        await this.save(client, message.value as FormValue);
        return;

      case 'test':
        await this.test(client, message.value as FormValue);
        return;

      case 'fetchModels':
        await this.fetchModels(client, message as unknown as {
          provider: string;
          baseUrl?: string;
          apiKey?: string;
          connectionId?: string;
        });
        return;
    }
  }

  /** Answer a webview request that cannot be sent, in the shape the webview waits for. */
  private refuse(type: string, reason: string): void {
    switch (type) {
      case 'save':
        this.post({ type: 'saveFailed', message: `Could not save: ${reason}.` });
        return;
      case 'test':
        this.post({ type: 'testResult', ok: false, message: `Could not test: ${reason}.` });
        return;
      case 'fetchModels':
        this.post({ type: 'models', error: reason });
        return;
    }
  }

  private async loadContext(client: SyndatisClient): Promise<FormContext> {
    // Personas need the connection and MCP catalogues; the others don't,
    // so only pay for what the form will actually show.
    const needsCatalogues = this.kind === 'persona';
    const [connections, mcpServers, nativePlugins, workflows] = await Promise.all([
      needsCatalogues ? client.getConnections().catch(() => []) : Promise.resolve([]),
      needsCatalogues ? client.getMcpServers().catch(() => []) : Promise.resolve([]),
      needsCatalogues ? client.getNativePlugins().catch(() => []) : Promise.resolve([]),
      needsCatalogues ? client.listWorkflows().catch(() => []) : Promise.resolve([]),
    ]);

    return {
      providers: ALL_PROVIDERS,
      modelListingProviders: MODEL_LISTING_PROVIDERS,
      connections: connections.map((c) => ({
        id: c.id,
        name: c.active === false ? `${c.name} (inactive)` : c.name,
        provider: c.provider,
        model: c.model,
      })),
      mcpServers: mcpServers.map((s) => s.name),
      nativePlugins: nativePlugins.map((p) => p.name),
      // Flatten each workflow to its id + parameters. Pre-fill defaults from the
      // workflow's saved defaultParams, falling back to the parameter's own
      // declared default, so the form shows sensible starting values.
      workflows: workflows.map((w) => ({
        id: w.id,
        params: (w.config?.inputParameters ?? []).map((p) => ({
          name: p.name,
          type: p.type,
          label: p.label,
          defaultValue: w.config?.defaultParams?.[p.name] ?? p.defaultValue,
          enum: p.enum,
          description: p.description,
          placeholder: p.placeholder,
        })),
      })),
    };
  }

  private async save(client: SyndatisClient, value: FormValue): Promise<void> {
    try {
      switch (this.kind) {
        case 'connection': {
          const conn = value as ConnectionConfig;
          if (this.mode === 'create') await client.saveConnection(conn);
          else await client.updateConnection(conn.id, conn);
          break;
        }
        case 'persona': {
          const persona = value as PersonaConfig;
          if (this.mode === 'create') await client.savePersona(persona);
          else await client.updatePersona(persona.id, persona);
          break;
        }
        case 'mcpServer': {
          const server = value as McpServerConfig;
          if (this.mode === 'create') await client.saveMcpServer(server);
          else await client.updateMcpServer(server.name, server);
          break;
        }
      }
      this.onSaved();
      vscode.window.showInformationMessage(`Saved ${label(this.kind)} “${nameOf(value)}”.`);
      this.panel.dispose();
    } catch (err) {
      this.post({ type: 'saveFailed', message: errorText(err) });
      showError('save', err);
    }
  }

  private async test(client: SyndatisClient, value: FormValue): Promise<void> {
    try {
      if (this.kind === 'connection') {
        const result = await client.testConnection(value as ConnectionConfig);
        this.post({
          type: 'testResult',
          ok: result.success,
          message: result.success
            ? (result.response ?? 'Connection succeeded.')
            : (result.error ?? 'Connection failed.'),
          // The probed input modalities, when the test established them.
          ...(result.modalities ? { modalities: result.modalities } : {}),
        });
      } else if (this.kind === 'mcpServer') {
        const result = await client.testMcpServer(value as McpServerConfig);
        this.post({ type: 'testResult', ok: result.ok, message: describeMcpTest(result) });
      }
    } catch (err) {
      this.post({ type: 'testResult', ok: false, message: errorText(err) });
    }
  }

  private async fetchModels(
    client: SyndatisClient,
    req: { provider: string; baseUrl?: string; apiKey?: string; connectionId?: string },
  ): Promise<void> {
    if (!MODEL_LISTING_PROVIDERS.includes(req.provider as ModelProvider)) {
      this.post({
        type: 'models',
        error: `${req.provider} does not support model listing.`,
      });
      return;
    }
    try {
      // A saved connection is named by `connectionId`: the server uses the key it holds.
      const models = await client.fetchModels(req.provider as ModelProvider, {
        baseUrl: req.baseUrl,
        providerApiKey: req.apiKey,
        connectionId: req.connectionId,
      });
      this.post({ type: 'models', models: models.map((m) => m.id) });
    } catch (err) {
      this.post({ type: 'models', error: errorText(err) });
    }
  }

  private post(message: unknown): void {
    void this.panel.webview.postMessage(message);
  }

  private render(): string {
    const webview = this.panel.webview;
    const base = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview');
    const script = webview.asWebviewUri(vscode.Uri.joinPath(base, 'forms.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(base, 'style.css'));
    return renderWebviewDocument(webview, {
      script,
      style,
      title: 'Syndatis',
      bodyClass: 'form',
    });
  }

  dispose(): void {
    FormPanel.open.delete(this.mapKey);
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
  }

  static disposeAll(): void {
    for (const panel of [...FormPanel.open.values()]) panel.panel.dispose();
  }
}

// ---- helpers ----

function identify(kind: FormKind, value: FormValue): string {
  return kind === 'mcpServer'
    ? (value as McpServerConfig).name
    : (value as ConnectionConfig | PersonaConfig).id;
}

function nameOf(value: FormValue): string {
  return (value as { name?: string }).name ?? '';
}

function label(kind: FormKind): string {
  return kind === 'mcpServer' ? 'MCP server' : kind;
}

function formTitle(kind: FormKind, mode: 'create' | 'edit', value?: FormValue): string {
  const noun = kind === 'mcpServer' ? 'MCP Server' : kind === 'persona' ? 'Persona' : 'Connection';
  return mode === 'create' ? `New ${noun}` : `${noun}: ${value ? nameOf(value) : ''}`;
}

function formIcon(kind: FormKind): string {
  return kind === 'connection' ? 'plug' : kind === 'persona' ? 'person' : 'server-process';
}

function defaultValue(kind: FormKind): Partial<FormValue> {
  switch (kind) {
    case 'connection':
      return { id: '', name: '', provider: 'openai-compatible' } as Partial<ConnectionConfig>;
    case 'persona':
      return { id: '', name: '', mcpServers: [] } as Partial<PersonaConfig>;
    case 'mcpServer':
      return { name: '', type: 'stdio', command: '', args: [], env: {} } as Partial<McpServerConfig>;
  }
}
