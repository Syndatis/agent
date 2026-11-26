import type { ServerState, Status } from './types';

/** `2h 14m`, `9m`, `45s` — the window has more room than the tray menu. */
export function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${Math.floor(seconds)}s`;
}

/** ISO timestamp → local date and time, or the raw string if unparseable. */
export function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function stateLabel(state: ServerState): string {
  switch (state) {
    case 'running':
      return 'Running';
    case 'adopted':
      return 'Running (started elsewhere)';
    case 'starting':
      return 'Starting…';
    case 'failed':
      return 'Failed';
    case 'stopped':
    default:
      return 'Stopped';
  }
}

/**
 * The one-line explanation under the state pill.
 *
 * Ordering matters: a failure message is the most useful thing on screen when
 * there is one, and the "can't start" hint only helps while nothing is up.
 */
export function stateDetail(status: Status): string {
  if (status.message) return status.message;
  if (status.health) {
    const summary = `pid ${status.health.pid} · up ${formatUptime(status.health.uptimeSeconds)} · server v${status.health.version}`;
    // Worth saying: this app holds no child for it and stops it by pid.
    return status.reclaimed ? `${summary} · reclaimed` : summary;
  }
  if (!status.canStart) {
    return 'No built Syndatis checkout found. Set the workspace folder in Settings, then run `pnpm build` there.';
  }
  return `Nothing is listening on ${status.url}.`;
}

/** Which controls the window offers, mirroring the tray menu's logic. */
export function availableActions(status: Status): {
  start: boolean;
  stop: boolean;
  restart: boolean;
} {
  const running = status.state === 'running' || status.state === 'adopted';
  const ours = status.state === 'running';
  return {
    start: !running && status.canStart,
    // An adopted server belongs to whoever started it.
    stop: ours,
    restart: ours || (!running && status.canStart),
  };
}
