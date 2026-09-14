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
  /** Ours only because a previous manager died without reaping it. */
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

export interface ApiKey {
  id: number;
  key: string;
  creationDate: string;
  description: string | null;
  status: string;
}
