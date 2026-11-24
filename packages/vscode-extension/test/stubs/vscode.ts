/**
 * Stub for the `vscode` module.
 *
 * The real one is injected by the extension host and cannot be imported
 * outside it, so any extension-host module is untestable without a stand-in.
 * `vitest.config.ts` aliases `vscode` here.
 *
 * Deliberately minimal: it exists so modules can be IMPORTED, letting their
 * pure logic be tested. Anything that actually drives the editor (quick
 * picks, panels, tree views) needs the real host and is verified by running
 * the extension, not from here — a fake elaborate enough to simulate that
 * would be testing the fake.
 */

export enum QuickPickItemKind {
  Separator = -1,
  Default = 0,
}

export enum ProgressLocation {
  SourceControl = 1,
  Window = 10,
  Notification = 15,
}

export enum ConfigurationTarget {
  Global = 1,
  Workspace = 2,
  WorkspaceFolder = 3,
}

export enum TreeItemCollapsibleState {
  None = 0,
  Collapsed = 1,
  Expanded = 2,
}

export enum StatusBarAlignment {
  Left = 1,
  Right = 2,
}

export enum ViewColumn {
  Active = -1,
  Beside = -2,
  One = 1,
}

const notImplemented = (name: string) => () => {
  throw new Error(`vscode.${name} is not available outside the extension host.`);
};

export const window = {
  showQuickPick: notImplemented('window.showQuickPick'),
  showInputBox: notImplemented('window.showInputBox'),
  showInformationMessage: notImplemented('window.showInformationMessage'),
  showWarningMessage: notImplemented('window.showWarningMessage'),
  showErrorMessage: notImplemented('window.showErrorMessage'),
  showOpenDialog: notImplemented('window.showOpenDialog'),
  withProgress: notImplemented('window.withProgress'),
  createOutputChannel: notImplemented('window.createOutputChannel'),
  createStatusBarItem: notImplemented('window.createStatusBarItem'),
  createTreeView: notImplemented('window.createTreeView'),
  createWebviewPanel: notImplemented('window.createWebviewPanel'),
  registerWebviewPanelSerializer: notImplemented('window.registerWebviewPanelSerializer'),
  setStatusBarMessage: notImplemented('window.setStatusBarMessage'),
};

export const workspace = {
  getConfiguration: () => ({ get: () => undefined, update: notImplemented('config.update') }),
  onDidChangeConfiguration: () => ({ dispose: () => undefined }),
  workspaceFolders: undefined as unknown[] | undefined,
};

export const commands = {
  registerCommand: () => ({ dispose: () => undefined }),
  executeCommand: notImplemented('commands.executeCommand'),
};

export const env = {
  clipboard: { writeText: notImplemented('env.clipboard.writeText') },
  asExternalUri: notImplemented('env.asExternalUri'),
  openExternal: notImplemented('env.openExternal'),
};

export class EventEmitter<T> {
  private listeners: Array<(value: T) => void> = [];
  readonly event = (listener: (value: T) => void): { dispose: () => void } => {
    this.listeners.push(listener);
    return { dispose: () => undefined };
  };
  fire(value: T): void {
    for (const listener of this.listeners) listener(value);
  }
  dispose(): void {
    this.listeners = [];
  }
}

export class TreeItem {
  constructor(
    public label?: string,
    public collapsibleState?: TreeItemCollapsibleState,
  ) {}
}

export class ThemeIcon {
  constructor(
    public readonly id: string,
    public readonly color?: unknown,
  ) {}
}

export class ThemeColor {
  constructor(public readonly id: string) {}
}

export class MarkdownString {
  constructor(public value = '') {}
}

export class Disposable {
  constructor(private readonly callOnDispose: () => void = () => undefined) {}
  dispose(): void {
    this.callOnDispose();
  }
}

export const Uri = {
  file: (p: string) => ({ fsPath: p, scheme: 'file', toString: () => `file://${p}` }),
  parse: (v: string) => ({ fsPath: v, scheme: 'untitled', toString: () => v }),
  joinPath: (base: { fsPath: string }, ...parts: string[]) => ({
    fsPath: [base.fsPath, ...parts].join('/'),
    scheme: 'file',
    toString: () => `file://${[base.fsPath, ...parts].join('/')}`,
  }),
};

/** Present for `vscode.QuickPickItem` in type position. */
export interface QuickPickItem {
  label: string;
  description?: string;
  detail?: string;
  kind?: QuickPickItemKind;
}
