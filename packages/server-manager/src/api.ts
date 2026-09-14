import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

import type { ApiKey, Settings, Status } from './types';

export const getStatus = (): Promise<Status> => invoke('get_status');
export const startServer = (): Promise<Status> => invoke('start_server');
export const stopServer = (): Promise<Status> => invoke('stop_server');
export const restartServer = (): Promise<Status> => invoke('restart_server');

export const getSettings = (): Promise<Settings> => invoke('get_settings');
export const saveSettings = (settings: Settings): Promise<Settings> =>
  invoke('save_settings', { settings });

export const listApiKeys = (): Promise<ApiKey[]> => invoke('list_api_keys');
export const createApiKey = (description: string | null): Promise<ApiKey> =>
  invoke('create_api_key', { description });
export const revokeApiKey = (id: number): Promise<void> => invoke('revoke_api_key', { id });
export const deleteApiKey = (id: number): Promise<void> => invoke('delete_api_key', { id });

export const logFilePath = (): Promise<string> => invoke('log_file_path');

/** Status pushes from the tray poller, so the window never has to poll too. */
export const onStatus = (handler: (status: Status) => void): Promise<UnlistenFn> =>
  listen<Status>('server-manager://status', (event) => handler(event.payload));

/** Failures from tray-initiated actions, which have no promise to reject. */
export const onError = (handler: (message: string) => void): Promise<UnlistenFn> =>
  listen<string>('server-manager://error', (event) => handler(event.payload));

/** The tray asking the window to open on a particular tab. */
export const onTabRequest = (handler: (tab: string) => void): Promise<UnlistenFn> =>
  listen<string>('server-manager://tab', (event) => handler(event.payload));
