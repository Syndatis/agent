export interface SseFrame {
  id?: string;
  data?: string;
}

/** Parse one complete SSE frame, preserving multiline data and the replay id. */
export function parseSseFrame(frame: string): SseFrame {
  const data: string[] = [];
  let id: string | undefined;
  for (const rawLine of frame.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    const colon = rawLine.indexOf(':');
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    let value = colon === -1 ? '' : rawLine.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'id') id = value;
  }
  return { id, data: data.length > 0 ? data.join('\n') : undefined };
}

export function findSseFrameBoundary(buffer: string): number {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');
  if (lf === -1) return crlf;
  if (crlf === -1) return lf;
  return Math.min(lf, crlf);
}

/** Stateful decoder for arbitrary network chunks; incomplete tails stay buffered. */
export class SseFrameDecoder {
  private buffer = '';

  push(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const frames: SseFrame[] = [];
    let boundary = findSseFrameBoundary(this.buffer);
    while (boundary !== -1) {
      const frame = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary).replace(/^(\r?\n){2}/, '');
      frames.push(parseSseFrame(frame));
      boundary = findSseFrameBoundary(this.buffer);
    }
    return frames;
  }

  reset(): void {
    this.buffer = '';
  }
}
