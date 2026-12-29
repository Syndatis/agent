/**
 * The three configuration views — Connections, Personas, MCP Servers.
 *
 * All three are flat lists over a REST collection with the same lifecycle,
 * so they share one generic provider and differ only in how they fetch and
 * how each row is rendered.
 */
import * as vscode from 'vscode';

import { ALL_PROVIDERS, type ConnectionConfig, type McpServerConfig, type PersonaConfig } from '../api/types';
import { logError } from '../log';
import type { ServerLink } from '../server-link';
import { isCodingProvider } from '../session-capabilities';

export class ConfigItem<T> extends vscode.TreeItem {
  constructor(
    readonly value: T,
    /** Stable key used by the edit/delete/duplicate commands. */
    readonly key: string,
    label: string,
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.id = key;
  }
}

interface RenderExtra {
  defaultId?: string | null;
  /** The connection chosen as the default native one, and the one actually used. */
  nativeDefault?: { id: string | null; effectiveId: string | null } | null;
}

type Renderer<T> = (value: T, extra: RenderExtra) => ConfigItem<T>;

/** Providers that answer a one-shot request: neither a CLI nor speech. Mirrors core's isTextConnection. */
export const isTextProvider = (provider: string | undefined): boolean => (ALL_PROVIDERS as readonly string[]).includes(provider ?? '');

export class ConfigTreeProvider<T>
  implements vscode.TreeDataProvider<ConfigItem<T>>, vscode.Disposable
{
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly link: ServerLink,
    /** Human-readable view name, used only in log messages. */
    private readonly name: string,
    private readonly fetch: (link: ServerLink) => Promise<{ items: T[] } & RenderExtra>,
    private readonly render: Renderer<T>,
  ) {
    this.disposables.push(link.onDidChange(() => this.refresh()));
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: ConfigItem<T>): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: ConfigItem<T>): Promise<Array<ConfigItem<T>>> {
    if (element) return [];
    // Await the initial connection so the first render isn't empty until a
    // manual reload (the link connects asynchronously).
    if (!(await this.link.ensureClient())) return [];
    try {
      const { items, ...extra } = await this.fetch(this.link);
      return items.map((item) => this.render(item, extra));
    } catch (err) {
      logError(`${this.name} view: failed to load`, err);
      return [];
    }
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
    for (const d of this.disposables) d.dispose();
  }
}

// ---- connections ----

export function createConnectionsTree(link: ServerLink): ConfigTreeProvider<ConnectionConfig> {
  return new ConfigTreeProvider<ConnectionConfig>(
    link,
    'Connections',
    async (l) => {
      const client = l.client!;
      // The default marker is a separate endpoint; a failure there should
      // not cost us the list itself.
      const [items, defaultId, nativeDefault] = await Promise.all([
        client.getConnections(),
        client.getDefaultConnectionId().catch(() => null),
        client.getDefaultNativeConnection().catch(() => null),
      ]);
      return { items, defaultId, nativeDefault };
    },
    (conn, { defaultId, nativeDefault }) => {
      const isDefault = conn.id === defaultId;
      const text = isTextProvider(conn.provider);
      const isNative = text && conn.id === nativeDefault?.id;
      // Used for one-shot requests without being chosen: say so, since that
      // is how an out-of-credit connection came to answer every title.
      const usedForNative = text && !isNative && conn.id === nativeDefault?.effectiveId;
      const item = new ConfigItem(conn, conn.id, conn.name || conn.id);
      // Deactivated (out of credit, say): kept, but nothing new runs on it.
      const active = conn.active !== false;
      item.description = [
        active ? undefined : 'inactive',
        isNative ? 'native default' : usedForNative ? 'native (fallback)' : undefined,
        conn.provider,
        conn.model,
      ].filter(Boolean).join(' · ');
      item.iconPath = new vscode.ThemeIcon(
        !active ? 'circle-slash' : isDefault ? 'star-full' : 'plug',
        active && isDefault ? new vscode.ThemeColor('charts.yellow') : undefined,
      );
      item.tooltip = new vscode.MarkdownString(
        [
          `**${conn.name}**${isDefault ? ' — _default_' : ''}${isNative ? ' — _default native_' : ''}${active ? '' : ' — _inactive_'}`,
          '',
          isNative ? '- Workflows, personas, titles and progress updates run on it.' : undefined,
          usedForNative ? '- Workflows, personas, titles and progress updates run on it because no default native connection is chosen. Use **Set as Default Native Connection** to choose one.' : undefined,
          `- Provider: \`${conn.provider}\``,
          conn.model ? `- Model: \`${conn.model}\`` : undefined,
          conn.baseUrl ? `- Base URL: ${conn.baseUrl}` : undefined,
          conn.contextWindow ? `- Context window: ${conn.contextWindow}` : undefined,
          conn.stallTimeout ? `- Stall timeout: ${conn.stallTimeout} ms` : undefined,
          conn.fallbackConnectionId ? `- Fallback: \`${conn.fallbackConnectionId}\`` : undefined,
          `- Id: \`${conn.id}\``,
        ]
          .filter((l) => l !== undefined)
          .join('\n'),
      );
      item.contextValue = [
        isDefault ? 'connection.default' : 'connection.notdefault',
        active ? 'active' : 'inactive',
        text ? (isNative ? 'native' : 'notnative') : undefined,
        // A coding-agent connection: its status (sign-in, usage where it has them) is on the menu.
        isCodingProvider(conn.provider) ? 'agent' : undefined,
      ].filter(Boolean).join(' ');
      item.command = {
        command: 'syndatis.connection.edit',
        title: 'Edit Connection',
        arguments: [item],
      };
      return item;
    },
  );
}

// ---- personas ----

export function createPersonasTree(link: ServerLink): ConfigTreeProvider<PersonaConfig> {
  return new ConfigTreeProvider<PersonaConfig>(
    link,
    'Personas',
    async (l) => ({ items: await l.client!.getPersonas() }),
    (persona) => {
      const item = new ConfigItem(persona, persona.id, persona.name || persona.id);
      const mcpCount = persona.mcpServers?.length ?? 0;
      item.description = [
        persona.model,
        mcpCount ? `${mcpCount} MCP` : undefined,
      ]
        .filter(Boolean)
        .join(' · ');
      item.iconPath = new vscode.ThemeIcon('person');
      item.tooltip = new vscode.MarkdownString(
        [
          `**${persona.name}**`,
          persona.description ? `\n${persona.description}\n` : undefined,
          persona.connectionId ? `- Connection: \`${persona.connectionId}\`` : undefined,
          mcpCount ? `- MCP servers: ${persona.mcpServers!.join(', ')}` : undefined,
          `- Id: \`${persona.id}\``,
        ]
          .filter((l) => l !== undefined)
          .join('\n'),
      );
      item.contextValue = 'persona';
      item.command = {
        command: 'syndatis.persona.edit',
        title: 'Edit Persona',
        arguments: [item],
      };
      return item;
    },
  );
}

// ---- MCP servers ----

export function createMcpServersTree(link: ServerLink): ConfigTreeProvider<McpServerConfig> {
  return new ConfigTreeProvider<McpServerConfig>(
    link,
    'MCP Servers',
    async (l) => ({ items: await l.client!.getMcpServers() }),
    (server) => {
      const item = new ConfigItem(server, server.name, server.name);
      const remote = server.type === 'http' || server.type === 'sse' || server.type === 'streamable-http';
      item.description = remote ? `${server.type} · ${server.url ?? ''}` : (server.type ?? server.command);
      item.iconPath = new vscode.ThemeIcon(remote ? 'globe' : 'server-process');
      item.tooltip = new vscode.MarkdownString(
        [
          `**${server.name}**`,
          '',
          remote
            ? `- URL: \`${server.url ?? ''}\``
            : `- Command: \`${server.command ?? ''}${server.args?.length ? ' ' + server.args.join(' ') : ''}\``,
          server.type ? `- Type: \`${server.type}\`` : undefined,
          remote && server.headers && Object.keys(server.headers).length
            ? `- Headers: ${Object.keys(server.headers).join(', ')}`
            : undefined,
          server.env && Object.keys(server.env).length
            ? `- Env: ${Object.keys(server.env).join(', ')}`
            : undefined,
        ]
          .filter((l) => l !== undefined)
          .join('\n'),
      );
      item.contextValue = 'mcpServer';
      item.command = {
        command: 'syndatis.mcpServer.edit',
        title: 'Edit MCP Server',
        arguments: [item],
      };
      return item;
    },
  );
}
