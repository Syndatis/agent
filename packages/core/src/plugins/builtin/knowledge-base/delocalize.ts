import { localDetail } from './write-policy.js';

/** What this machine calls itself and where its work lives, so it can be taken out of a text. */
export interface LocalContext {
  /** Checkouts and working directories: a path inside one keeps its part below it. */
  directories: string[];
  home: string;
  hostname: string;
}

export const LOCAL_PATH = '[local path]';
export const LOCAL_HOST = '[local host]';

const PATH_CHARS = String.raw`[^\s\x60'")\]}>,;|]`;
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const OCTET = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)';

/** Keep the punctuation that ends a sentence out of the path before it. */
function dropPath(match: string, replacement: string): string {
  return replacement + (/[.:]+$/.exec(match)?.[0] ?? '');
}

/**
 * `text` without what only means something on this machine: paths, session
 * ids, LAN addresses, host names, e-mail addresses. A path inside a known
 * checkout keeps its part below the checkout, which is what a reader with the
 * same repository can use.
 */
export function delocalize(text: string, context: LocalContext): string {
  let out = text.replace(/file:\/\/(?=\/)/g, '');
  const directories = [...new Set(context.directories.map((d) => d.replace(/\/+$/, '')).filter((d) => d.length > 1 && d !== context.home))]
    .sort((a, b) => b.length - a.length);
  for (const directory of directories) {
    const forms = [directory];
    if (context.home && directory.startsWith(`${context.home}/`)) forms.push(`~${directory.slice(context.home.length)}`);
    for (const form of forms) {
      out = out.replace(new RegExp(`${escapeRegExp(form)}/(?=[\\w.@-])`, 'g'), '');
      out = out.replace(new RegExp(`${escapeRegExp(form)}/?(?![\\w-])`, 'g'), 'the checkout');
    }
  }
  if (context.home.length > 1) {
    out = out.replace(new RegExp(`${escapeRegExp(context.home)}(?![\\w-])${PATH_CHARS}*`, 'g'), (m) => dropPath(m, LOCAL_PATH));
  }
  return out
    .replace(new RegExp(String.raw`(^|[\s\x60'"(\[{=:,>])(?:/(?:devel|home|media|mnt|tmp|root|Users|Volumes|srv|data|run/user|var/tmp|var/folders|private)/|~/)${PATH_CHARS}*`, 'g'),
      (m, before: string) => before + dropPath(m, LOCAL_PATH))
    .replace(new RegExp(String.raw`\b[A-Za-z]:\\${PATH_CHARS}+`, 'g'), (m) => dropPath(m, LOCAL_PATH))
    .replace(/\bsess_\d{10,}_[0-9a-f]+\b/g, 'an earlier session')
    .replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b/gi, '[address]')
    .replace(new RegExp(`\\b(?:192\\.168\\.${OCTET}|172\\.(?:1[6-9]|2\\d|3[01])\\.${OCTET})\\.${OCTET}\\b`, 'g'), LOCAL_HOST)
    .replace(new RegExp(`(//|@)10\\.${OCTET}\\.${OCTET}\\.${OCTET}\\b`, 'g'), `$1${LOCAL_HOST}`)
    .replace(new RegExp(`\\b10\\.${OCTET}\\.${OCTET}\\.${OCTET}(?=:\\d)`, 'g'), LOCAL_HOST)
    .replace(/\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:local|lan)(?![\w-]|\.\w)/gi, LOCAL_HOST)
    .replace(hostPattern(context.hostname), LOCAL_HOST);
}

/** The host's own name as a word. A short or generic one ("pc", "server") would take ordinary words with it. */
function hostPattern(hostname: string): RegExp {
  const name = hostname.split('.')[0];
  const generic = /^(localhost|server|desktop|laptop|linux|ubuntu|debian|fedora|windows|macbook|machine|computer|workstation|home|host|main|node)$/i;
  if (name.length < 4 || generic.test(name)) return /(?!)/g;
  return new RegExp(`\\b${escapeRegExp(name)}\\b`, 'gi');
}

const SECRETS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
];

/** Why a text may not leave this machine even after {@link delocalize}, if there is a reason. */
export function shareRefusal(...texts: Array<string | undefined>): string | undefined {
  if (texts.some((text) => text && SECRETS.some((pattern) => pattern.test(text)))) return 'it may hold a credential';
  const detail = localDetail(...texts);
  return detail ? 'it still names a local detail' : undefined;
}
