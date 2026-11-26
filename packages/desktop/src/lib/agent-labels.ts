import { agentName, effortLabel, type ExecutorModelCatalog } from '@syndatis-agent/session-view';

export { agentName, effortLabel };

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
