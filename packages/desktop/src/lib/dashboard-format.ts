/** How the dashboard words times, task kinds and summaries, on the desktop and the phone. */
import type { DashboardTask } from '@syndatis-agent/session-view';

export const KIND_LABELS: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex', chat: 'Chat', workflow: 'Workflow' };
export const STATE_LABELS: Record<DashboardTask['state'], string> = { running: 'Running', 'needs-input': 'Needs input', paused: 'Paused' };

/** "4 min ago", "3 h ago", "2 days ago". */
export function relativeTime(value: string, now = Date.now()): string {
  const at = Date.parse(value);
  if (Number.isNaN(at)) return '';
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** A message's Markdown as one line of plain text, for a two-line summary (identifiers keep their underscores). */
export function plainSummary(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .split('\n')
    .filter((line) => !/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line))
    .map((line) => (line.trim().startsWith('|') ? line.split('|').map((c) => c.trim()).filter(Boolean).join(' · ') : line))
    .join('\n')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(^|\s)(#{1,6}|>)\s+/g, '$1')
    .replace(/\*\*(\S(?:[\s\S]*?\S)?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The task's name within its project ("" for the project's Default task). */
export function taskLabel(data: { projects: Array<{ id: string; name: string; tasks: Array<{ id: string; name: string }> }> } | undefined, projectId: string, taskId: string): { project: string; task: string } {
  const project = data?.projects.find((p) => p.id === projectId);
  const task = project?.tasks.find((t) => t.id === taskId)?.name ?? '';
  return { project: project?.name ?? projectId, task: task === 'Default' ? '' : task };
}
