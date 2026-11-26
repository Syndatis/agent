/**
 * Shared session-transcript model.
 *
 * Every surface (desktop GUI, VS Code plugin, CLI TUI) reduces the server's SSE
 * stream with this and then renders the result its own way.
 */
export * from './tool-label.js';
export * from './transcript.js';
export * from './session-wire.js';
export * from './workspace.js';
export * from './text.js';
export * from './todo-tree.js';
export * from './todo-types.js';
export * from './todo-sync.js';
export * from './todo-events.js';
export * from './notifications.js';
export * from './time.js';

export * from './agent-connection.js';
