/**
 * Mirrors of the Rust types the manager commands return. Kept hand-written
 * rather than generated: there are four of them, and the Rust side already
 * carries `#[serde(rename_all = "camelCase")]` so the shapes line up.
 */

export type ServerState = 'stopped' | 'starting' | 'running' | 'adopted' | 'failed';

export interface Health {
  status: string;
  pid: number;
  startedAt: string;
  uptimeSeconds: number;
  version: string;
  host: string;
  port: number;
  managed: boolean;
}

export interface Status {
  state: ServerState;
  url: string;
  health: Health | null;
  message: string | null;
  logFile: string;
  canStart: boolean;
  /**
   * Ours, but not this app's child: a previous manager died without reaping
   * it, or our server restarted itself into a detached replacement.
   */
  reclaimed: boolean;
}

export interface Settings {
  host: string;
  port: number;
  nodeBin: string;
  workspaceRoot: string | null;
  startOnLaunch: boolean;
  autostart: boolean;
}

/** A key just minted: the one time its full value is handed out. */
export interface ApiKey {
  id: number;
  key: string;
  creationDate: string;
  description: string | null;
  status: string;
}

/** A key as the listing has it: `hint` is its first and last characters. */
export interface ApiKeyListing {
  id: number;
  hint: string;
  creationDate: string;
  description: string | null;
  status: string;
}
