import type { ExecutorModelCatalog } from '@syndatis-agent/session-view';

/** The CLI behind an agent connection, as the user knows it. */
export function agentName(provider: string | undefined): string {
  return provider === 'claude-code' ? 'Claude Code' : provider === 'codex' ? 'Codex' : provider ?? '';
}

/** An effort level as the pickers name it. */
export function effortLabel(effort: string): string {
  return effort === 'xhigh' ? 'Extra high' : effort.charAt(0).toUpperCase() + effort.slice(1);
}

/** A model's name from the CLI's catalogue, else its id. */
export function modelLabel(catalog: ExecutorModelCatalog | null | undefined, model: string | undefined): string | undefined {
  if (!model) return undefined;
  return catalog?.models.find((m) => m.id === model)?.name ?? model;
}

/** "Claude Code · Fable · high": what a chat on a CLI runs on. */
export function runsOnLabel(provider: string | undefined, model?: string, effort?: string, catalog?: ExecutorModelCatalog | null): string {
  return [agentName(provider), modelLabel(catalog, model), effort].filter(Boolean).join(' · ');
}

/** Whether a path is absolute on the server (POSIX, or a Windows drive or share). */
export function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\');
}
