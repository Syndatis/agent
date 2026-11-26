/**
 * A stand-in for `ServerLink` with what session surfaces read from it: the
 * client, the state, and `onDidChange`, which a test can fire with `change`.
 */
export interface FakeLink {
  client: unknown;
  current: { status: string; [key: string]: unknown };
  onDidChange(listener: (state: unknown) => void): { dispose(): void };
  /** Set the link's client and state, then tell every listener. */
  change(status: string, client?: unknown): void;
  requireClient(): Promise<unknown>;
}

export function fakeLink(client: unknown, status = client ? 'connected' : 'error'): FakeLink {
  const listeners = new Set<(state: unknown) => void>();
  const link: FakeLink = {
    client,
    current: { status },
    onDidChange(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    change(next, nextClient) {
      link.client = next === 'connected' ? nextClient : undefined;
      link.current = { status: next, ...(nextClient ? { client: nextClient } : {}) };
      for (const listener of [...listeners]) listener(link.current);
    },
    requireClient: async () => link.client,
  };
  return link;
}
