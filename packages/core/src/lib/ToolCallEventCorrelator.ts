interface PendingToolCall {
  id: string;
  rawId?: string;
  name: string;
  source?: string;
}

/**
 * Assign stable, locally-owned ids to instrumentation tool events.
 *
 * Provider ids are deliberately treated only as hints: OpenAI-compatible
 * endpoints in particular may omit them, reuse them, or add one only on the
 * completion event. Request/result pairs are matched within one run and
 * emitter by tool name, preferring an exact provider id and otherwise using
 * FIFO order. The returned id never contains or depends on the provider id.
 */
export class ToolCallEventCorrelator {
  private sequence = 0;
  private readonly pending: PendingToolCall[] = [];

  constructor(private readonly scope: string) {}

  request(rawId: string | undefined, name: string, source?: string): string {
    const id = `${this.scope}:tool:${++this.sequence}`;
    this.pending.push({ id, rawId: usable(rawId), name, source: usable(source) });
    return id;
  }

  result(rawId: string | undefined, name: string, source?: string): string {
    const providerId = usable(rawId);
    const emitter = usable(source);
    const scoped = (call: PendingToolCall) => call.name === name && call.source === emitter;

    let index = providerId
      ? this.pending.findIndex((call) => scoped(call) && call.rawId === providerId)
      : -1;
    if (index < 0) index = this.pending.findIndex(scoped);

    // Some malformed event producers omit the emitter only on the result.
    // Crossing emitters is safe only when there is exactly one pending call
    // with this name (and provider id, when supplied).
    if (index < 0 && !emitter) {
      const candidates = this.pending
        .map((call, candidateIndex) => ({ call, candidateIndex }))
        .filter(({ call }) =>
          call.name === name && (!providerId || call.rawId === providerId),
        );
      if (candidates.length === 1) index = candidates[0].candidateIndex;
    }

    if (index >= 0) return this.pending.splice(index, 1)[0].id;
    return `${this.scope}:tool:${++this.sequence}:orphan-result`;
  }

  /** Drop unfinished calls when the owner starts a new turn or run. */
  reset(): void {
    this.pending.length = 0;
  }
}

function usable(value: string | undefined): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}
