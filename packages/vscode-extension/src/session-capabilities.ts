/**
 * What a session is and what can be done to it, decided once for every
 * surface: the Actions menu and commands (`commands/session-actions.ts`) and
 * the webview header (`webview/session/session-header.ts`).
 *
 * No `vscode` or DOM import: the webview bundle imports this too.
 */
import { codingAgentHasGoal, isCodingProvider, type ChatGoal } from '@syndatis-agent/session-view';

import type { SessionSnapshot } from './api/types';

/** Statuses of a run that is still going: neither resumable nor done. */
const LIVE = new Set(['running', 'waiting-input']);

/** Whether a run is still going (running, or waiting on the user). */
export function isLiveStatus(status: string): boolean {
  return LIVE.has(status);
}

export { goalStateLabel, isCodingProvider } from '@syndatis-agent/session-view';

/** The session a reflection chat reflects on (`metadata.reflectionOf`). */
export interface ReflectionTarget {
  id: string;
  title: string;
}

export function reflectionTargetOf(metadata: unknown): ReflectionTarget | undefined {
  const of = (metadata as { reflectionOf?: { id?: unknown; title?: unknown } } | undefined)?.reflectionOf;
  return of && typeof of.id === 'string' && of.id
    ? { id: of.id, title: typeof of.title === 'string' ? of.title : '' }
    : undefined;
}

/** The session a followup chat continues from (`metadata.followupOf`). */
export interface FollowupTarget {
  id: string;
  title: string;
  connectionName?: string;
  provider?: string;
  model?: string;
}

export function followupTargetOf(metadata: unknown): FollowupTarget | undefined {
  const of = (metadata as { followupOf?: Record<string, unknown> } | undefined)?.followupOf;
  if (!of || typeof of.id !== 'string' || !of.id) return undefined;
  return {
    id: of.id,
    title: typeof of.title === 'string' ? of.title : '',
    ...(typeof of.connectionName === 'string' && of.connectionName ? { connectionName: of.connectionName } : {}),
    ...(typeof of.provider === 'string' && of.provider ? { provider: of.provider } : {}),
    ...(typeof of.model === 'string' && of.model ? { model: of.model } : {}),
  };
}

export interface SessionFacts {
  id: string;
  type: SessionSnapshot['type'];
  status: string;
  title: string;
  /** The coding agent a chat drives (`claude-code`, `codex`, `antigravity`, `mistral-agents`). */
  external?: string;
  /** No session started it. Only a top-level chat can carry a goal. */
  topLevel: boolean;
  connectionId?: string;
  model?: string;
  effort?: string;
  projectDirectory?: string;
  goal: ChatGoal | null;
  /** A reflection chat: the session it reflects on. */
  reflectionOf?: ReflectionTarget;
  /** A followup chat: the previous session it continues from. */
  followupOf?: FollowupTarget;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

/** The parts of a snapshot the facts are read from. */
export type SessionFactsSource = Pick<SessionSnapshot, 'id' | 'type' | 'status' | 'title' | 'metadata'>;

export function sessionFacts(snapshot: SessionFactsSource): SessionFacts {
  const meta = (snapshot.metadata ?? {}) as Record<string, unknown>;
  const goal = meta.goal && typeof meta.goal === 'object' ? (meta.goal as ChatGoal) : null;
  const reflectionOf = reflectionTargetOf(meta);
  const followupOf = followupTargetOf(meta);
  return {
    id: snapshot.id,
    type: snapshot.type,
    status: snapshot.status,
    title: snapshot.title?.trim() || snapshot.id,
    external: str(meta.externalProvider),
    topLevel: !str(meta.parentSessionId),
    connectionId: str(meta.connectionId),
    model: str(meta.model),
    effort: str(meta.effort),
    projectDirectory: str(meta.projectDirectory),
    goal,
    ...(reflectionOf ? { reflectionOf } : {}),
    ...(followupOf ? { followupOf } : {}),
  };
}

export interface SessionCapabilities {
  goal: boolean;
  changeConnection: boolean;
  changeModel: boolean;
  workingDirectory: boolean;
  browseFiles: boolean;
  deliverables: boolean;
  resume: boolean;
  compact: boolean;
  /** Open a reflection chat on it: any session but a reflection itself (a run can be read, not nudged). */
  reflect: boolean;
  /** Open a followup chat on a chosen connection: any chat except a reflection. */
  followup: boolean;
  /** Generate a title from the transcript: the server reads a chat's transcript only. A workflow run is renamed by hand. */
  generateTitle: boolean;
}

export function sessionCapabilities(facts: SessionFacts): SessionCapabilities {
  const chat = facts.type === 'chat';
  const native = chat && !facts.external;
  return {
    // On a Claude Code or Codex chat the goal is the CLI's own /goal, on Mistral Agents the server's; Antigravity has none.
    goal: chat && facts.topLevel && (native || codingAgentHasGoal(facts.external)),
    // A chat with history of its own cannot move onto an agent, nor off one.
    changeConnection: native,
    changeModel: chat && isCodingProvider(facts.external),
    workingDirectory: native,
    browseFiles: !!facts.projectDirectory,
    deliverables: chat,
    // The server refuses a completed or a running run; the button says so rather than failing.
    resume: facts.type === 'workflow' && !isLiveStatus(facts.status) && facts.status !== 'completed',
    compact: native,
    reflect: !facts.reflectionOf,
    followup: chat && !facts.reflectionOf,
    generateTitle: chat,
  };
}
