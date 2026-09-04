import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = path.join(root, 'packages');
const failures = [];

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
function localPatterns() {
  const file = path.join(root, 'scripts', 'boundary-patterns.local.json');
  if (!fs.existsSync(file)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(raw)) throw new Error('expected an array of regex sources');
    return raw.map((source) => new RegExp(source));
  } catch (error) {
    // A malformed local file must be loud: silently scanning with fewer
    // patterns than intended is exactly how a leak slips through.
    failures.push(`scripts/boundary-patterns.local.json: ${error.message}`);
    return [];
  }
}

const publicForbidden = [
  /@syndatis-agent\/syndatis/,
  /packages[\\/]syndatis/,
  /\.\.[\\/]syndatis[\\/]/,
  ...localPatterns(),
];
const proprietaryForbidden = [
  /\.\.\/\.\.\/\.\.\/core\/src/,
  /\.\.\/\.\.\/\.\.\/server\/src/,
  /@syndatis-agent\/server\/src/,
  /@syndatis-agent\/core\/src/,
];
const sourceExtensions = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json']);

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

const rootTsconfig = fs.readFileSync(path.join(root, 'tsconfig.json'), 'utf8');
if (/packages[\\/]syndatis|@syndatis-agent\/syndatis/.test(rootTsconfig)) {
  failures.push('tsconfig.json: public root project must not reference the proprietary package');
}

if (failures.length > 0) {
  console.error(`Package-boundary check failed:\n${failures.map((failure) => `- ${failure}`).join('\n')}`);
  process.exit(1);
}
console.log('Package boundaries are clean.');
