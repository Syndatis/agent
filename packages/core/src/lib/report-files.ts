/**
 * Where a delegated run's deliverable ends up on disk. A report that exists
 * only as a tool result is read once by the model and gone at the next
 * context condensation, so every workflow report, and every persona
 * subagent's `finalize` report, is saved under `<project>/.synagent/reports/`;
 * a workflow caller can also direct a copy to a repo path.
 */
import * as fs from 'fs';
import * as path from 'path';

import { resolveInsideRoot } from '../services/path-confinement.js';

export function resolveProjectPath(rootDir: string, requested: string): string {
  return resolveInsideRoot(rootDir, requested, {
    outside: `path must be inside the project directory: ${requested}`,
    symlink: `path must stay inside the project directory (symlink escape): ${requested}`,
  });
}

/**
 * Persist a workflow report to disk, under `<project>/.synagent/reports/`
 * (see above); the model can also direct a copy to a repo path via
 * `save_report_to`.
 *
 * Returns the saved paths (project-relative) and a validation error for a
 * rejected `save_report_to` (outside the project) — the auto-save still
 * happens in that case.
 */
export function saveReportFiles(
  report: string,
  workflowId: string,
  workingDirectory: string | undefined,
  requestedPath: unknown,
): { autoPath?: string; requestedPath?: string; error?: string } {
  if (!workingDirectory || !report.trim()) return {};
  const out: { autoPath?: string; requestedPath?: string; error?: string } = {};

  try {
    const dir = resolveProjectPath(workingDirectory, path.join('.synagent', 'reports'));
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const slug = workflowId.replace(/[^a-zA-Z0-9_-]+/g, '-');
    const file = path.join(dir, `${stamp}-${slug}.md`);
    fs.writeFileSync(file, report, 'utf8');
    out.autoPath = path.relative(workingDirectory, file);
  } catch (err) {
    console.warn(`[workflow-tools] report auto-save failed:`, err);
  }

  if (typeof requestedPath === 'string' && requestedPath.trim()) {
    try {
      const resolved = resolveProjectPath(workingDirectory, requestedPath.trim());
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, report, 'utf8');
        out.requestedPath = path.relative(workingDirectory, resolved);
    } catch (err) {
      out.error = `Failed to write '${requestedPath}': ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return out;
}
