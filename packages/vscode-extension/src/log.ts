/**
 * Shared output channel.
 *
 * Tree providers can't surface a failure in their own UI — an exception just
 * yields an empty list, which is indistinguishable from "nothing here". They
 * log here instead, so "Syndatis" in the Output panel explains an empty view.
 */
import * as vscode from 'vscode';

let channel: vscode.LogOutputChannel | undefined;

export function initLog(context: vscode.ExtensionContext): void {
  channel = vscode.window.createOutputChannel('Syndatis', { log: true });
  context.subscriptions.push(channel);
}

export function logInfo(message: string): void {
  channel?.info(message);
}

export function logError(message: string, err?: unknown): void {
  const detail = err instanceof Error ? (err.stack ?? err.message) : err ? String(err) : '';
  channel?.error(detail ? `${message}: ${detail}` : message);
}

/** An error's message, or the value itself as text. */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** "Syndatis: could not <action> — <why>" as an error notification. */
export function showError(action: string, err: unknown): void {
  vscode.window.showErrorMessage(`Syndatis: could not ${action} — ${errorText(err)}`);
}
