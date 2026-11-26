/**
 * What a workflow run hands back to the model that started it: the report,
 * cut to fit inline, with the full text saved under `.synagent/reports/`
 * (and wherever the caller asked). Shared by the registry workflow tools and
 * the ad-hoc workflow tool.
 */
import { saveReportFiles } from '../lib/report-files.js';

/** Reports longer than this are truncated inline; the file has the full text. */
export const INLINE_REPORT_CAP = 16_000;

function section(name: string, value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return `## ${name}\n\n${text}`;
}

/**
 * The report of an in-process run. The run's `__result` is every state
 * parameter as JSON; when the End state named outputParams (`__output`),
 * those are the report — one section each, with the success message and any
 * error summary.
 */
export function runReport(output: Record<string, unknown> | undefined): string {
  const raw = output?.__result;
  if (typeof raw !== 'string') return JSON.stringify(output ?? {}, null, 2);
  let params: Record<string, unknown>;
  try {
    params = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return raw;
  }
  const chosen = params?.__output;
  if (!chosen || typeof chosen !== 'object' || Object.keys(chosen).length === 0) return raw;
  const parts: string[] = [];
  if (typeof params.__successMessage === 'string' && params.__successMessage) parts.push(params.__successMessage);
  for (const [name, value] of Object.entries(chosen as Record<string, unknown>)) parts.push(section(name, value));
  if (typeof params.errorSummary === 'string' && params.errorSummary) parts.push(section('errors', params.errorSummary));
  return parts.join('\n\n');
}

export interface PackagedReport {
  __result: string;
  report_file?: string;
  saved_to?: string;
  save_report_to_error?: string;
}

/**
 * Save `report` (as `<stamp>-<label>.md` under the working directory's
 * `.synagent/reports/`, plus `saveTo` when given) and return it for the tool
 * result: inline up to {@link INLINE_REPORT_CAP}, then a pointer to the file.
 */
export function packageReport(report: string, label: string, workingDirectory: string | undefined, saveTo: unknown): PackagedReport {
  const saved = saveReportFiles(report, label, workingDirectory, saveTo);
  const inline =
    report.length > INLINE_REPORT_CAP
      ? `${report.slice(0, INLINE_REPORT_CAP)}\n\n…[truncated — full report saved to ${saved.requestedPath ?? saved.autoPath ?? 'nowhere (no project directory)'}]`
      : report;
  return {
    __result: inline,
    ...(saved.autoPath ? { report_file: saved.autoPath } : {}),
    ...(saved.requestedPath ? { saved_to: saved.requestedPath } : {}),
    ...(saved.error ? { save_report_to_error: saved.error } : {}),
  };
}
