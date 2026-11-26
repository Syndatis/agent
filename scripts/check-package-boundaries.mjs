import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isProprietary, licenseFailures, listPackages } from './lib/workspace-packages.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const warnings = [];

const packages = listPackages(root);
for (const pkg of packages) failures.push(...licenseFailures(pkg));
const proprietary = packages.filter(isProprietary);

/**
 * Extra denylist patterns, one regex source per array entry: from the
 * gitignored `scripts/boundary-patterns.local.json`, or, where that file
 * cannot exist (CI), from `$SYNDATIS_BOUNDARY_PATTERNS` holding the same
 * JSON array.
 *
 * Customer and asset names are themselves confidential — naming them inline
 * here would leak through this very repository the thing the check exists to
 * protect. Keep those in the local file; the generic path patterns below stay
 * public because they identify nothing.
 */
function confidentialPatterns() {
  const file = path.join(root, 'scripts', 'boundary-patterns.local.json');
  const fromEnv = process.env.SYNDATIS_BOUNDARY_PATTERNS?.trim();
  let source;
  let text;
  if (fs.existsSync(file)) {
    source = 'scripts/boundary-patterns.local.json';
    text = fs.readFileSync(file, 'utf8');
  } else if (fromEnv) {
    source = '$SYNDATIS_BOUNDARY_PATTERNS';
    text = fromEnv;
  } else {
    // Absence is legitimate — the file is gitignored, so a fresh clone and CI
    // both start without it. It must not fail the build. But it must not pass
    // quietly either: with no patterns loaded, every disclosure check below is
    // a no-op, and a check that reports success while testing nothing is worse
    // than no check at all.
    warnings.push(
      'scripts/boundary-patterns.local.json is absent and $SYNDATIS_BOUNDARY_PATTERNS is unset — NO customer/asset '
      + 'name patterns are loaded, so the disclosure scan checked nothing. Only the structural import-boundary rules ran.',
    );
    return [];
  }
  try {
    const raw = JSON.parse(text);
    if (!Array.isArray(raw)) throw new Error('expected an array of regex sources');
    if (raw.length === 0) throw new Error('is empty — remove it or give it patterns');
    return raw.map((pattern) => new RegExp(pattern, 'i'));
  } catch (error) {
    // A malformed list must be loud: silently scanning with fewer patterns
    // than intended is exactly how a leak slips through.
    failures.push(`${source}: ${error.message}`);
    return [];
  }
}

/** Names that must never appear in anything this repository carries. */
const confidential = confidentialPatterns();

/**
 * Imports that would couple a public package to the proprietary one. These are
 * about *code structure*, so they apply only to package sources — prose is
 * free to discuss `packages/syndatis`, and the docs that explain this very
 * boundary necessarily do.
 */
const publicForbidden = [
  /@syndatis-agent\/syndatis/,
  /packages[\\/]syndatis/,
  /\.\.[\\/]syndatis[\\/]/,
];
const proprietaryForbidden = [
  /\.\.\/\.\.\/\.\.\/core\/src/,
  /\.\.\/\.\.\/\.\.\/server\/src/,
  /@syndatis-agent\/server\/src/,
  /@syndatis-agent\/core\/src/,
];
const sourceExtensions = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json']);

/** Extensions that are never text; anything else is read and judged by its bytes. */
const binaryExtensions = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.icns', '.webp', '.bmp', '.svgz',
  '.wav', '.mp3', '.ogg', '.flac', '.mp4', '.webm', '.pdf',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.zip', '.gz', '.tgz', '.xz', '.7z', '.jar', '.keystore', '.jks',
  '.so', '.dylib', '.dll', '.exe', '.node', '.wasm', '.bin', '.sqlite', '.db',
]);

/**
 * Everything the repository carries: git's tracked set plus whatever is
 * untracked but not ignored (about to join it).
 *
 * Asked from git rather than walked, because the question this answers is
 * "what would this repository disclose", and that is exactly git's tracked set
 * plus whatever is staged to join it. Walking the filesystem gets both ends
 * wrong: it misses nothing but reads gitignored working data — `.synagent/`
 * agent reports, build output, scratch screenshots — which is deliberately
 * excluded and would fail the check forever, while still not proving anything
 * about what ships.
 */
function repositoryFiles() {
  if (!fs.existsSync(path.join(root, '.git'))) {
    warnings.push('not a git checkout — skipped the disclosure scan and the public import rules');
    return undefined;
  }
  try {
    const listing = execFileSync('git', ['ls-files', '-c', '-o', '--exclude-standard', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    return listing.split('\0').filter(Boolean);
  } catch (error) {
    // We are in a checkout and git still could not enumerate it. Skipping here
    // would mean reporting "clean" for a tree nobody examined.
    failures.push(`could not list repository files: ${error.message}`);
    return undefined;
  }
}

/** A file's text, or undefined for a binary one: a known binary extension, or a NUL byte where git looks for one. */
function readText(full) {
  if (binaryExtensions.has(path.extname(full).toLowerCase())) return undefined;
  const bytes = fs.readFileSync(full);
  if (bytes.subarray(0, 8000).includes(0)) return undefined;
  return bytes.toString('utf8');
}

function within(rel, dir) {
  return rel === dir || rel.startsWith(`${dir}/`);
}

// ---- the repository's files: disclosure everywhere, import rules in public packages ----

const proprietaryDirs = proprietary.map((pkg) => pkg.relative.split(path.sep).join('/'));
const files = repositoryFiles();
let scanned = 0;
const binary = [];
for (const rel of files ?? []) {
  // The proprietary package never ships: git must not carry it at all.
  if (proprietaryDirs.some((dir) => within(rel, dir))) {
    failures.push(`${rel}: the proprietary package must stay out of git (it is gitignored)`);
    continue;
  }
  const full = path.join(root, rel);
  // `git ls-files -c` still lists a tracked file deleted from the worktree.
  if (!fs.existsSync(full)) continue;
  // git stores a symlink as its target path, not the target's content, so the
  // content is only disclosed if the target is itself in the repository — and
  // then it is scanned under its own name. Following the link here would just
  // report the same bytes twice (AGENTS.md -> CLAUDE.md).
  if (fs.lstatSync(full).isSymbolicLink()) continue;
  const text = readText(full);
  if (text === undefined) {
    binary.push(rel);
    continue;
  }
  scanned++;
  for (const pattern of confidential) {
    if (pattern.test(text)) failures.push(`${rel}: confidential name matched by ${pattern}`);
  }
  if (within(rel, 'packages') && sourceExtensions.has(path.extname(rel))) {
    for (const pattern of publicForbidden) {
      if (pattern.test(text)) failures.push(`${rel}: forbidden boundary reference ${pattern}`);
    }
  }
}

// A source file read as binary carries something git hides from a diff, and
// it escapes the scan: say which.
const hidden = binary.filter((rel) => sourceExtensions.has(path.extname(rel)) || ['.md', '.txt', '.rs', '.yml', '.yaml'].includes(path.extname(rel)));
for (const rel of hidden) failures.push(`${rel}: a text file with a NUL byte — git shows it as binary, and the scan cannot read it`);

// ---- the proprietary package: its own import rules, on its working tree (git does not list it) ----

function scanProprietary(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'coverage', 'target'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) scanProprietary(full);
    else if (sourceExtensions.has(path.extname(entry.name))) {
      const text = fs.readFileSync(full, 'utf8');
      for (const pattern of proprietaryForbidden) {
        if (pattern.test(text)) failures.push(`${path.relative(root, full)}: forbidden boundary reference ${pattern}`);
      }
    }
  }
}
for (const pkg of proprietary) scanProprietary(pkg.dir);

const rootTsconfig = fs.readFileSync(path.join(root, 'tsconfig.json'), 'utf8');
if (/packages[\\/]syndatis|@syndatis-agent\/syndatis/.test(rootTsconfig)) {
  failures.push('tsconfig.json: public root project must not reference the proprietary package');
}

for (const warning of warnings) console.warn(`Warning: ${warning}`);

if (failures.length > 0) {
  console.error(`Package-boundary check failed:\n${failures.map((failure) => `- ${failure}`).join('\n')}`);
  process.exit(1);
}
console.log(
  files
    ? `Package boundaries are clean. Disclosure scan: ${scanned} text files the repository carries `
      + `(every type, packages included) against ${confidential.length} name pattern${confidential.length === 1 ? '' : 's'}; `
      + `${binary.length} binary file${binary.length === 1 ? '' : 's'} skipped.`
    : 'Package boundaries are clean (no git listing, so no disclosure scan).',
);
