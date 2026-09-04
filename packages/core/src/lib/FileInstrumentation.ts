import * as fs from 'fs';
import * as path from 'path';

import { Instrumentation, InstrumentationEvent } from "./instrumentation.js";

/**
 * Appends every instrumentation event to a log file as JSON Lines —
 * one `{ts, emitter, type, data}` object per line — so a full run
 * transcript (prompts, completions, tool calls/results, state events)
 * can be grepped or replayed with standard tools.
 *
 * Pass `fileName` to get a stable, caller-chosen file (e.g.
 * `<executionId>.jsonl` for a workflow run); without it a unique
 * timestamp-based name is generated, matching the historical behaviour
 * of this class.
 */
export class FileInstrumentation implements Instrumentation {
  private logFilename: string;
  private errorLogged = false;

  constructor(logDirectory: string, fileName?: string) {
    this.logFilename = path.join(
      logDirectory,
      fileName ?? `instrumentation-${new Date().toISOString().replace(/:/g, '-')}.jsonl`,
    );
    try {
      fs.mkdirSync(logDirectory, { recursive: true });
    } catch (error: unknown) {
      console.error(`Error creating log directory: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Absolute path of the file this sink appends to. */
  getLogFilePath(): string {
    return this.logFilename;
  }

  emit(event: InstrumentationEvent): void {
    try {
      const line = JSON.stringify(
        {
          ts: new Date().toISOString(),
          emitter: event.emitter,
          type: event.type,
          data: event.data,
        },
        // Error instances serialize to {} by default; the error events
        // (e.g. tool_call failure carries `data.error`) are precisely the
        // lines someone greps a transcript for, so expand them.
        (_key, value) =>
          value instanceof Error
            ? { name: value.name, message: value.message, stack: value.stack }
            : value,
      );
      fs.appendFileSync(this.logFilename, `${line}\n`);
      this.errorLogged = false;
    } catch (error: unknown) {
      // Log the first failure, then stay quiet until a write succeeds
      // again — a missing disk must not flood the console once per event.
      if (!this.errorLogged) {
        this.errorLogged = true;
        console.error(`Error writing to log file ${this.logFilename}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
