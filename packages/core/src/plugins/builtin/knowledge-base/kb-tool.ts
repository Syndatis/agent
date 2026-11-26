/**
 * Plumbing the knowledge-base tools share: opening the base, who is writing,
 * where the call runs and what the session may read.
 */
import { getSubagentHost } from '../../../lib/subagent-host.js';
import { getEffectiveWorkingDirectory } from '../../../lib/working-directory.js';
import { openKnowledgeBase, scopeFilter, type KnowledgeBase, type KnowledgeEntry, type ScopeVisibility } from '../../../services/knowledge/index.js';
import { getWorkspaceScope, type WorkspaceScope } from '../../../services/workspace/index.js';
import { compactFailure as fail } from '../tool-response.js';

/** A tool executor over the open base: an unavailable base or a thrown error comes back as a failure the model can read. */
export function withKnowledgeBase(run: (kb: KnowledgeBase, args: Record<string, unknown>) => Promise<string>) {
  return async (args: Record<string, unknown>): Promise<string> => {
    const { kb, error } = await openKnowledgeBase();
    if (!kb) return fail(error ?? 'Knowledge base unavailable.');
    try {
      return await run(kb, args);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  };
}

/** Who is writing: `override` when the tools were made for one writer, else the persona running the tool, else the chat. */
export function writerOrigin(override?: string): string {
  if (override) return override;
  try {
    return getSubagentHost()?.selfPersonaId ?? 'chat';
  } catch {
    return 'chat';
  }
}

/** Provenance: the directory this ran in. NOT the entry's scope. */
export function callDirectory(): string | undefined {
  try {
    return getEffectiveWorkingDirectory() || undefined;
  } catch {
    return undefined;
  }
}

/** The project and task this session is filed under, or undefined outside one. */
export function sessionScope(): WorkspaceScope | undefined {
  try {
    return getWorkspaceScope();
  } catch {
    return undefined;
  }
}

/** What the caller may read: global, plus this session's project and task. */
export function sessionVisibility(): ScopeVisibility | undefined {
  const scope = sessionScope();
  return scope ? { projectId: scope.projectId, taskId: scope.taskId } : undefined;
}

/** Whether this session may read `entry`, by the same rule the base's queries apply. */
export function visibleToSession(entry: Pick<KnowledgeEntry, 'scope' | 'scopeId'>): boolean {
  return scopeFilter({ visibleTo: sessionVisibility() })(entry);
}
