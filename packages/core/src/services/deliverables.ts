/**
 * Deliverables: files a run produces for the user (an HTML report, a PDF, a
 * markdown write-up) kept in one folder of the working directory and served
 * by the server, so the user opens a link instead of hunting the disk.
 *
 * The folder is `.synagent/deliverables/` under the working directory, next
 * to the other working data (`reports`, `history`) and out of the project's
 * own tree. The server owns the links (they are signed with its secret and
 * name the session whose directory holds the file), so core reaches it
 * through a provider slot, like the session history and the hardware queue.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** Folder of a working directory that holds its deliverables. */
export const DELIVERABLES_DIR = path.join('.synagent', 'deliverables');

export function deliverablesDirFor(workingDirectory: string): string {
  return path.join(workingDirectory, DELIVERABLES_DIR);
}

export async function rejectDeliverableSymlinks(root: string, target: string): Promise<void> {
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Path leaves the deliverables folder.');
  }
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (stat?.isSymbolicLink()) throw new Error('Symlinks are not allowed in deliverables paths.');
  }
}

export async function resolveDeliverablesDir(workingDirectory: string): Promise<string> {
  const root = await fs.realpath(workingDirectory);
  const folder = deliverablesDirFor(root);
  await rejectDeliverableSymlinks(root, folder);
  return folder;
}

export interface DeliverableLink {
  /** Absolute URL that serves the file (or, for the folder, a listing). */
  url: string;
  /** The session the link is filed under: the one whose directory holds it. */
  sessionId: string;
}

export interface DeliverableLinkProvider {
  /**
   * A link to `absolutePath` (a file or folder inside a deliverables folder)
   * for a session, or null when that session's directory does not hold it.
   */
  link(sessionId: string, absolutePath: string): Promise<DeliverableLink | null>;
}

let provider: DeliverableLinkProvider | undefined;

export function setDeliverableLinkProvider(next: DeliverableLinkProvider | undefined): void {
  provider = next;
}

export function getDeliverableLinkProvider(): DeliverableLinkProvider | undefined {
  return provider;
}
