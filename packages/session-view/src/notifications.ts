/**
 * "Finished" notices: which top-level sessions that completed or failed the
 * user has not seen yet. The first poll is a baseline (everything finished
 * before it is read), a session's finish is shown once, sessions a run spawned
 * and upkeep runs are never shown, and the session on screen is read as it
 * finishes. Where the state is kept, and how a notice is shown, is the client's.
 */

/** A top-level session that finished (`/api/session-completions`). */
export interface CompletionNotice {
  id: string;
  title: string;
  kind: string;
  finishedAt: string;
  error: boolean;
  parentSessionId?: string;
  maintenance?: boolean;
}

export interface NotificationState {
  baselineAt?: string;
  read: Record<string, string>;
  unread: Record<string, CompletionNotice>;
}

export const emptyNotifications = (): NotificationState => ({ read: {}, unread: {} });

export type NotificationAction =
  | { type: 'poll'; completions: CompletionNotice[]; generatedAt: string; openId?: string }
  | { type: 'read'; id: string; at?: string }
  | { type: 'read-all' };

export function notificationReducer(state: NotificationState, action: NotificationAction): NotificationState {
  const next = { ...state, read: { ...state.read }, unread: { ...state.unread } };
  if (action.type === 'read' || action.type === 'read-all') {
    for (const id of action.type === 'read' ? [action.id] : Object.keys(next.unread)) {
      const at = action.type === 'read' ? action.at ?? next.unread[id]?.finishedAt : next.unread[id]?.finishedAt;
      if (at && (!next.read[id] || at > next.read[id])) next.read[id] = at;
      delete next.unread[id];
    }
    return next;
  }
  const baseline = !state.baselineAt;
  next.baselineAt ??= action.generatedAt;
  for (const row of action.completions) {
    if (row.parentSessionId || row.maintenance || !Number.isFinite(Date.parse(row.finishedAt))) {
      delete next.unread[row.id];
      continue;
    }
    if (baseline || row.id === action.openId || row.finishedAt <= next.baselineAt!) {
      if (!next.read[row.id] || row.finishedAt > next.read[row.id]) next.read[row.id] = row.finishedAt;
      delete next.unread[row.id];
    } else if (row.finishedAt > (next.read[row.id] ?? '') &&
      row.finishedAt > (next.unread[row.id]?.finishedAt ?? '')) {
      next.unread[row.id] = row;
    }
  }
  return next;
}
