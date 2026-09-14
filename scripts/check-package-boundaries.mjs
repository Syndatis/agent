import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = path.join(root, 'packages');
const failures = [];
const warnings = [];

const packageDirs = fs.readdirSync(packagesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(packagesDir, entry.name, 'package.json')))
  .map((entry) => entry.name);

for (const name of packageDirs) {
  const manifestPath = path.join(packagesDir, name, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (name === 'syndatis') {
    if (manifest.private !== true) failures.push(`${manifestPath}: proprietary package must be private`);
    if (manifest.license !== 'UNLICENSED') failures.push(`${manifestPath}: proprietary package must be UNLICENSED`);
  } else {
    if (manifest.private === true) failures.push(`${manifestPath}: public package must not be private`);
    if (manifest.license !== 'MIT') failures.push(`${manifestPath}: public package must use the MIT license`);
  }
}

/**
 * Extra denylist patterns, one regex source per array entry, loaded from a
 * gitignored file when present.
 *
 * Customer and asset names are themselves confidential — naming them inline
 * here would leak through this very repository the thing the check exists to
 * protect. Keep those in the local file; the generic path patterns below stay
 * public because they identify nothing.
 */
function confidentialPatterns() {
  const file = path.join(root, 'scripts', 'boundary-patterns.local.json');
  if (!fs.existsSync(file)) {
    // Absence is legitimate — the file is gitignored, so a fresh clone and CI
    // both start without it. It must not fail the build. But it must not pass
    // quietly either: with no patterns loaded, every disclosure check below is
    // a no-op, and a check that reports success while testing nothing is worse
    // than no check at all.
    warnings.push(
      'scripts/boundary-patterns.local.json is absent — NO customer/asset name patterns are loaded, '
      + 'so the disclosure scan checked nothing. Only the structural import-boundary rules ran.',
    );
    return [];
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(raw)) throw new Error('expected an array of regex sources');
    if (raw.length === 0) throw new Error('is empty — remove it or give it patterns');
    return raw.map((source) => new RegExp(source, 'i'));
  } catch (error) {
    // A malformed local file must be loud: silently scanning with fewer
    // patterns than intended is exactly how a leak slips through.
    failures.push(`scripts/boundary-patterns.local.json: ${error.message}`);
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
  ...confidential,
];
const proprietaryForbidden = [
  /\.\.\/\.\.\/\.\.\/core\/src/,
  /\.\.\/\.\.\/\.\.\/server\/src/,
  /@syndatis-agent\/server\/src/,
  /@syndatis-agent\/core\/src/,
];
const sourceExtensions = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json']);

/** Anything outside the packages that can carry readable text. */
const proseExtensions = new Set([
  ...sourceExtensions,
  '.md', '.markdown', '.txt', '.yml', '.yaml', '.html', '.http', '.xml', '.csv', '.env',
]);

function scan(dir, patterns) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'coverage', 'target'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) scan(full, patterns);
    else if (sourceExtensions.has(path.extname(entry.name))) {
      const text = fs.readFileSync(full, 'utf8');
      for (const pattern of patterns) {
        if (pattern.test(text)) failures.push(`${path.relative(root, full)}: forbidden boundary reference ${pattern}`);
      }
    }
  }
}

for (const name of packageDirs) {
  scan(path.join(packagesDir, name), name === 'syndatis' ? proprietaryForbidden : publicForbidden);
}

/**
 * Everything the repository carries outside `packages/`: the root files,
 * `docs/`, `scripts/`, `.github/` and friends.
 *
 * Asked from git rather than walked, because the question this answers is
 * "what would this repository disclose", and that is exactly git's tracked set
 * plus whatever is staged to join it. Walking the filesystem gets both ends
 * wrong: it misses nothing but reads gitignored working data — `.synagent/`
 * agent reports, build output, scratch screenshots — which is deliberately
 * excluded and would fail the check forever, while still not proving anything
 * about what ships.
 */
function repositoryFilesOutsidePackages() {
  if (!fs.existsSync(path.join(root, '.git'))) {
    warnings.push('not a git checkout — skipped the disclosure scan outside packages/');
    return [];
  }
  let listing;
  try {
    listing = execFileSync('git', ['ls-files', '-c', '-o', '--exclude-standard', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    // We are in a checkout and git still could not enumerate it. Skipping here
    // would mean reporting "clean" for a tree nobody examined.
    failures.push(`could not list repository files: ${error.message}`);
    return [];
  }
  return listing.split('\0').filter(Boolean).filter((rel) => !rel.startsWith('packages/'));
}

for (const rel of repositoryFilesOutsidePackages()) {
  if (!proseExtensions.has(path.extname(rel))) continue;
  const full = path.join(root, rel);
  // `git ls-files -c` still lists a tracked file deleted from the worktree.
  if (!fs.existsSync(full)) continue;
  // git stores a symlink as its target path, not the target's content, so the
  // content is only disclosed if the target is itself in the repository — and
  // then it is scanned under its own name. Following the link here would just
  // report the same bytes twice (AGENTS.md -> CLAUDE.md).
  if (fs.lstatSync(full).isSymbolicLink()) continue;
  const text = fs.readFileSync(full, 'utf8');
  for (const pattern of confidential) {
    if (pattern.test(text)) failures.push(`${rel}: confidential name matched by ${pattern}`);
  }
}

const rootTsconfig = fs.readFileSync(path.join(root, 'tsconfig.json'), 'utf8');
if (/packages[\\/]syndatis|@syndatis-agent\/syndatis/.test(rootTsconfig)) {
  failures.push('tsconfig.json: public root project must not reference the proprietary package');
}

for (const warning of warnings) console.warn(`Warning: ${warning}`);

if (failures.length > 0) {
  console.error(`Package-boundary check failed:\n${failures.map((failure) => `- ${failure}`).join('\n')}`);
  process.exit(1);
}
console.log('Package boundaries are clean.');
