import { realpath, stat } from 'node:fs/promises';

import { CODING_PROVIDERS, isCodingProvider } from '@syndatis-agent/session-view';

/**
 * A request to start a session that the caller has to fix: a working
 * directory that is not there, an unknown project, a bad setting. Routes
 * answer it 400 with this message. Before it, a phone that sent a mistyped
 * directory got "An internal server error occurred." and nothing more.
 */
export class SessionRequestError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'SessionRequestError';
  }
}

/**
 * `directory` resolved through its symlinks, when it is a directory this
 * server can open. Otherwise a `SessionRequestError` naming the path and what
 * is wrong with it. Any other failure is the server's own and is rethrown.
 */
export async function sessionDirectory(directory: string): Promise<string> {
  let resolved: string;
  try {
    resolved = await realpath(directory);
  } catch (err) {
    throw directoryError(err, directory) ?? err;
  }
  let isDirectory: boolean;
  try {
    isDirectory = (await stat(resolved)).isDirectory();
  } catch (err) {
    throw directoryError(err, directory) ?? err;
  }
  if (!isDirectory) throw new SessionRequestError(`${directory} on the server is a file, not a directory.`);
  return resolved;
}

function directoryError(err: unknown, directory: string): SessionRequestError | undefined {
  switch ((err as NodeJS.ErrnoException | undefined)?.code) {
    case 'ENOENT':
      return new SessionRequestError(`No directory ${directory} on the server.`);
    case 'ENOTDIR':
      return new SessionRequestError(`No directory ${directory} on the server: part of the path is a file.`);
    case 'EACCES':
    case 'EPERM':
      return new SessionRequestError(`The server may not open ${directory} (permission denied).`);
    case 'ELOOP':
      return new SessionRequestError(`${directory} on the server is a loop of symbolic links.`);
    case 'ENAMETOOLONG':
      return new SessionRequestError(`The directory path is too long: ${directory.slice(0, 80)}…`);
    default:
      return undefined;
  }
}

const CODING_STRING_FIELDS = ['projectId', 'taskId', 'model', 'title'] as const;

/**
 * What is wrong with a `POST /api/agent-sessions` body of type "coding"
 * before anything is looked up, or null. Each answer names the field.
 */
export function codingRequestProblem(params: Record<string, unknown>): string | null {
  const { provider, projectDirectory, access } = params;
  if (!isCodingProvider(provider)) {
    return provider === undefined
      ? `A coding provider is required: ${CODING_PROVIDERS.join(', ')}.`
      : `Unknown coding provider '${String(provider)}': use ${CODING_PROVIDERS.join(', ')}.`;
  }
  if (typeof projectDirectory !== 'string' || !projectDirectory.trim()) {
    return 'A working directory on the server is required (projectDirectory).';
  }
  if (access !== undefined && access !== 'read-only' && access !== 'workspace-write') {
    return `Invalid access '${String(access)}': use read-only or workspace-write.`;
  }
  const wrong = CODING_STRING_FIELDS.find((key) => params[key] !== undefined && typeof params[key] !== 'string');
  return wrong ? `${wrong} must be a string.` : null;
}
