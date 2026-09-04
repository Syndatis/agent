/**
 * Owns the extension's link to a Syndatis server: the base URL (a setting),
 * the API key (SecretStorage), the live client, and the status-bar readout.
 *
 * Everything else in the extension asks this for a client and listens for
 * `onDidChange` to re-render when the link comes up, goes down, or is
 * re-pointed at a different server.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as vscode from 'vscode';

import { SyndatisClient } from './api/client';
import { ApiError } from './api/types';
import { logError, logInfo } from './log';

const SECRET_API_KEY = 'syndatis.apiKey';
/**
 * Fallback sources for the API key, tried (in order) only when SecretStorage
 * has none. They exist because Theia's SecretStorage is RAM-only when the OS
 * keyring is unavailable or contested (e.g. gnome-keyring vs KDE ksecretd both
 * claiming org.freedesktop.secrets) — a backend restart would otherwise drop
 * the credential and empty every view until the user re-enters it.
 */
const ENV_API_KEY = 'SYNDATIS_API_KEY';
const KEY_FILE_SETTING = 'apiKeyFile';

/**
 * How long to wait on SecretStorage before falling through to the other key
 * sources. Theia's SecretStorage is an RPC to a backend keyring bridge, and it
 * can wedge outright — never resolving, never rejecting. Observed: `activate()`
 * hung here indefinitely, so the extension never connected and the session list
 * stayed empty forever. A working lookup answers in single-digit milliseconds,
 * so this bound only ever fires on the broken path.
 */
const SECRET_LOOKUP_TIMEOUT_MS = 2_000;

/**
 * Resolve `promise`, or `undefined` if it rejects or outstays `ms`. Used to keep
 * one unresponsive credential source from taking the whole link down with it.
 */
function withTimeout<T>(promise: Thenable<T>, ms: number, what: string): Promise<T | undefined> {
  return Promise.race([
    Promise.resolve(promise).catch((err) => {
      logError(`${what} lookup failed`, err);
      return undefined;
    }),
    new Promise<undefined>((resolve) =>
      setTimeout(() => {
        logError(`${what} lookup did not answer within ${ms}ms — falling back to other sources`);
        resolve(undefined);
      }, ms),
    ),
  ]);
}

/** Auto-reconnect backoff while the server is unreachable. */
const RETRY_BASE_MS = 3_000;
const RETRY_MAX_MS = 30_000;

export type LinkState =
  | { status: 'unconfigured'; reason: string }
  | { status: 'connecting' }
  | { status: 'connected'; client: SyndatisClient }
  | { status: 'error'; message: string; client: SyndatisClient };

export class ServerLink implements vscode.Disposable {
  private readonly _onDidChange = new vscode.EventEmitter<LinkState>();
  readonly onDidChange = this._onDidChange.event;

  private state: LinkState = { status: 'unconfigured', reason: 'not initialised' };
  /** In-flight connect, so concurrent callers dedupe onto one attempt. */
  private inflight: Promise<LinkState> | undefined;
  /** Whether a connect has ever been kicked off (gates lazy auto-connect). */
  private attempted = false;
  private readonly statusBar: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  /** Pending auto-reconnect, live only while the link is down. */
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryAttempt = 0;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.statusBar.command = 'syndatis.configureServer';
    this.disposables.push(this.statusBar);

    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration('syndatis.serverUrl') ||
          e.affectsConfiguration(`syndatis.${KEY_FILE_SETTING}`)
        ) {
          void this.connect();
        }
      }),
    );
    this.disposables.push(
      context.secrets.onDidChange((e) => {
        if (e.key === SECRET_API_KEY) void this.connect();
      }),
    );
  }

  get current(): LinkState {
    return this.state;
  }

  /** The connected client, or undefined when the link isn't usable. */
  get client(): SyndatisClient | undefined {
    return this.state.status === 'connected' ? this.state.client : undefined;
  }

  /**
   * The connected client, prompting the user to finish setup if there isn't
   * one. Returns undefined if they decline — callers should then bail
   * silently rather than showing a second error.
   */
  async requireClient(): Promise<SyndatisClient | undefined> {
    if (this.state.status === 'connected') return this.state.client;

    if (this.state.status === 'unconfigured') {
      const pick = await vscode.window.showWarningMessage(
        'Syndatis is not configured yet.',
        'Configure server',
      );
      if (pick) await this.configure();
      return this.client;
    }

    // 'error' / 'connecting' — one retry, then surface what went wrong.
    const retried = await this.connect();
    if (retried.status === 'connected') return retried.client;
    const message = retried.status === 'error' ? retried.message : 'still connecting';
    const pick = await vscode.window.showErrorMessage(
      `Syndatis server unreachable: ${message}`,
      'Configure server',
    );
    if (pick) await this.configure();
    return this.client;
  }

  private get serverUrl(): string {
    return (vscode.workspace.getConfiguration('syndatis').get<string>('serverUrl') ?? '').trim();
  }

  /**
   * Resolve the API key. SecretStorage wins (what the user typed via the UI);
   * otherwise fall back to the `SYNDATIS_API_KEY` env var, then to a file named
   * by the `syndatis.apiKeyFile` setting. The fallbacks make the credential
   * survive a backend restart when SecretStorage is RAM-only.
   */
  private async resolveApiKey(): Promise<{ key: string; source: string }> {
    const stored = (
      await withTimeout(
        this.context.secrets.get(SECRET_API_KEY),
        SECRET_LOOKUP_TIMEOUT_MS,
        'SecretStorage',
      )
    )?.trim();
    if (stored) return { key: stored, source: 'SecretStorage' };

    const fromEnv = process.env[ENV_API_KEY]?.trim();
    if (fromEnv) return { key: fromEnv, source: `$${ENV_API_KEY}` };

    const keyFile = (
      vscode.workspace.getConfiguration('syndatis').get<string>(KEY_FILE_SETTING) ?? ''
    ).trim();
    if (keyFile) {
      const resolved = keyFile.startsWith('~')
        ? path.join(os.homedir(), keyFile.slice(1))
        : keyFile;
      try {
        const fromFile = (await fs.promises.readFile(resolved, 'utf8')).trim();
        if (fromFile) return { key: fromFile, source: `file ${keyFile}` };
      } catch (err) {
        logError(`Could not read syndatis.${KEY_FILE_SETTING} (${resolved})`, err);
      }
    }
    return { key: '', source: 'none' };
  }

  /**
   * (Re)establish the link and broadcast the outcome. Deduplicated so that
   * activation and a view's first render share one attempt instead of racing
   * two logins.
   */
  connect(): Promise<LinkState> {
    if (this.inflight) return this.inflight;
    this.attempted = true;
    this.inflight = this.doConnect().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  /**
   * The connected client, awaiting an in-flight or first connection attempt so
   * a view's FIRST render can wait the initial connect out instead of showing
   * empty until a manual reload. Never prompts; returns undefined when the link
   * can't come up (no key, or the server rejected/was unreachable). Does NOT
   * re-attempt after a failure — explicit retries (view focus, reconnect) do,
   * so a down server can't spin getChildren into a reconnect loop.
   */
  async ensureClient(): Promise<SyndatisClient | undefined> {
    if (this.state.status === 'connected') return this.state.client;
    if (this.inflight) {
      await this.inflight;
      return this.client;
    }
    if (!this.attempted) {
      await this.connect();
      return this.client;
    }
    return undefined;
  }

  /** (Re)establish the link and broadcast the outcome. */
  private async doConnect(): Promise<LinkState> {
    const baseUrl = this.serverUrl;
    const { key: apiKey, source } = await this.resolveApiKey();

    if (!baseUrl) {
      return this.setState({ status: 'unconfigured', reason: 'no server URL set' });
    }
    if (!apiKey) {
      return this.setState({
        status: 'unconfigured',
        reason: `no API key (set one via the status bar, or ${ENV_API_KEY} / syndatis.${KEY_FILE_SETTING})`,
      });
    }
    if (source !== 'SecretStorage') logInfo(`Using API key from ${source}.`);

    const client = new SyndatisClient({
      baseUrl,
      apiKey,
      onConnectionLost: () => this.noteConnectionLost(),
    });
    this.setState({ status: 'connecting' });
    try {
      await client.ping();
      return this.setState({ status: 'connected', client });
    } catch (err) {
      // Only a rejected login means the key itself is wrong. A 401 further in
      // means the credential was accepted but the session isn't carrying —
      // calling that "invalid API key" sends you hunting for the wrong thing.
      const message =
        err instanceof ApiError && err.status === 401
          ? err.body && typeof err.body === 'object' && 'error' in err.body
            ? String((err.body as { error: unknown }).error)
            : 'rejected by the server (401)'
          : err instanceof Error
            ? err.message
            : String(err);
      logError(`Connection to ${baseUrl} failed`, err);
      return this.setState({ status: 'error', message, client });
    }
  }

  /** Guided setup: server URL, then API key, then a live probe. */
  async configure(): Promise<void> {
    const url = await vscode.window.showInputBox({
      title: 'Syndatis server URL',
      prompt: 'Base URL of the @syndatis-agent/server instance',
      value: this.serverUrl || 'http://127.0.0.1:4040',
      ignoreFocusOut: true,
      validateInput: (v) => {
        const trimmed = v.trim();
        if (!trimmed) return 'A server URL is required.';
        try {
          const parsed = new URL(trimmed);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return 'URL must be http:// or https://';
          }
          return undefined;
        } catch {
          return 'Not a valid URL.';
        }
      },
    });
    if (url === undefined) return;

    await vscode.workspace
      .getConfiguration('syndatis')
      .update('serverUrl', url.trim(), vscode.ConfigurationTarget.Global);

    // Only prompt for a key if none is resolvable yet (SecretStorage, the
    // SYNDATIS_API_KEY env var, or the apiKeyFile setting).
    const { key: existing } = await this.resolveApiKey();
    if (!existing) {
      const stored = await this.promptForApiKey();
      if (!stored) return;
    }

    const state = await this.connect();
    if (state.status === 'connected') {
      vscode.window.showInformationMessage(`Connected to Syndatis at ${url.trim()}.`);
    } else if (state.status === 'error') {
      const pick = await vscode.window.showErrorMessage(
        `Could not reach Syndatis: ${state.message}`,
        'Change API key',
      );
      if (pick) await this.setApiKey();
    }
  }

  /** Prompt for and store an API key. Returns false if cancelled. */
  async promptForApiKey(): Promise<boolean> {
    const key = await vscode.window.showInputBox({
      title: 'Syndatis API key',
      prompt: 'A key from ~/.synagent/api_keys.sqlite, or the server’s SIDECAR_AUTH_TOKEN',
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() ? undefined : 'An API key is required.'),
    });
    if (key === undefined) return false;
    await this.context.secrets.store(SECRET_API_KEY, key.trim());
    return true;
  }

  async setApiKey(): Promise<void> {
    if (!(await this.promptForApiKey())) return;
    const state = await this.connect();
    if (state.status === 'connected') {
      vscode.window.showInformationMessage('Syndatis API key accepted.');
    } else if (state.status === 'error') {
      vscode.window.showErrorMessage(`Syndatis rejected the key: ${state.message}`);
    }
  }

  /**
   * A live request found the server unreachable. If we still believe we're
   * connected, re-verify: `connect()` re-pings, so a genuine outage flips us to
   * `error` (which arms `scheduleRetry`) and a false alarm settles back to
   * `connected`. Reconnecting from `connected` — rather than waiting for the
   * next visible poll — is what lets a server restart heal without a reload.
   * Ignored once we're already connecting/erroring, where a retry owns recovery.
   */
  private noteConnectionLost(): void {
    if (this.state.status === 'connected') void this.connect();
  }

  /**
   * Keep trying while the link is down.
   *
   * Without this a transient outage is permanent. `connect()` otherwise runs
   * only at activation, on a settings change, or when a command explicitly
   * needs a client — so a restarted server leaves every view empty and the
   * status bar red until the user reloads the window or happens to invoke a
   * command. Restarting the backing server is routine, so the client has to
   * heal on its own.
   */
  private scheduleRetry(): void {
    if (this.retryTimer) return;
    this.retryAttempt += 1;
    const delay = Math.min(RETRY_BASE_MS * 2 ** (this.retryAttempt - 1), RETRY_MAX_MS);
    logInfo(`Reconnecting in ${Math.round(delay / 1000)}s (attempt ${this.retryAttempt}).`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      // Only if still down — a manual reconnect may have won the race.
      if (this.state.status === 'error') void this.connect();
    }, delay);
  }

  private cancelRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryAttempt = 0;
  }

  private setState(next: LinkState): LinkState {
    // 'connecting' is transient — leave any pending retry alone so a failed
    // attempt doesn't reset the backoff.
    if (next.status === 'error') this.scheduleRetry();
    else if (next.status !== 'connecting') this.cancelRetry();

    this.state = next;
    void vscode.commands.executeCommand(
      'setContext',
      'syndatis.connected',
      next.status === 'connected',
    );
    this.renderStatusBar();
    this._onDidChange.fire(next);
    return next;
  }

  private renderStatusBar(): void {
    const host = this.serverUrl.replace(/^https?:\/\//, '') || 'unset';
    switch (this.state.status) {
      case 'connected':
        this.statusBar.text = `$(sparkle) Syndatis`;
        this.statusBar.tooltip = `Connected to ${this.serverUrl}`;
        this.statusBar.backgroundColor = undefined;
        break;
      case 'connecting':
        this.statusBar.text = `$(sync~spin) Syndatis`;
        this.statusBar.tooltip = `Connecting to ${this.serverUrl}…`;
        this.statusBar.backgroundColor = undefined;
        break;
      case 'error':
        this.statusBar.text = `$(error) Syndatis`;
        this.statusBar.tooltip = `${host}: ${this.state.message}`;
        this.statusBar.backgroundColor = new vscode.ThemeColor(
          'statusBarItem.errorBackground',
        );
        break;
      case 'unconfigured':
        this.statusBar.text = `$(plug) Syndatis`;
        this.statusBar.tooltip = `Syndatis: ${this.state.reason} — click to configure`;
        this.statusBar.backgroundColor = new vscode.ThemeColor(
          'statusBarItem.warningBackground',
        );
        break;
    }
    this.statusBar.show();
  }

  dispose(): void {
    this.cancelRetry();
    this._onDidChange.dispose();
    for (const d of this.disposables) d.dispose();
  }
}

/** Project directory handed to new sessions: setting, else workspace root. */
export function resolveProjectDirectory(): string | undefined {
  const configured = (
    vscode.workspace.getConfiguration('syndatis').get<string>('projectDirectory') ?? ''
  ).trim();
  if (configured) return configured;
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder?.uri.scheme === 'file' ? folder.uri.fsPath : undefined;
}
