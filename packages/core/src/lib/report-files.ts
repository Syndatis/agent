/**
 * Where a delegated run's deliverable ends up on disk. Reports used to exist
 * ONLY as a tool-result string — consumed once by the model and destroyed by
 * the next context condensation (the audiogen postmortem: 4/4 researcher
 * reports effectively lost, then re-derived by hand). Every workflow report,
 * and every persona subagent's `finalize` report, is auto-saved under
 * `<project>/.synagent/reports/`; a workflow caller can ALSO direct a copy to
 * a meaningful repo path.
 */
import * as fs from 'fs';
import * as path from 'path';

export function resolveProjectPath(rootDir: string, requested: string): string {
  const root = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
  const candidate = path.resolve(root, requested);
  const relative = path.relative(root, candidate);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`path must be inside the project directory: ${requested}`);
  }
  let ancestor = candidate;
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (fs.existsSync(ancestor)) {
    const real = fs.realpathSync(ancestor);
    const realRelative = path.relative(root, real);
    if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
      throw new Error(`path must stay inside the project directory (symlink escape): ${requested}`);
    }
  }
  return candidate;
}

/**
 * Persist a workflow report to disk. Reports used to exist ONLY as the tool
 * result string — consumed once by the model and destroyed by the next
 * context condensation (the audiogen postmortem: 4/4 researcher reports
 * effectively lost, then re-derived by hand). Every report is now
 * auto-saved under `<project>/.synagent/reports/`, and the model can ALSO
 * direct a copy to a meaningful repo path via `save_report_to`.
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
