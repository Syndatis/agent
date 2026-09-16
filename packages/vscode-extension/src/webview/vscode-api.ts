/** Handle on the host bridge injected into every webview. */
export interface VsCodeApi {
  postMessage(message: unknown): void;
  setState<T>(state: T): void;
  /** Whatever the last `setState` stored; survives the webview being rebuilt. */
  getState<T>(): T | undefined;
}

declare function acquireVsCodeApi(): VsCodeApi;

let cached: VsCodeApi | undefined;

/** `acquireVsCodeApi` may only be called once per webview document. */
export function getVsCodeApi(): VsCodeApi {
  if (!cached) cached = acquireVsCodeApi();
  return cached;
}
