import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

function listTarGz(archivePath) {
  const archive = gunzipSync(readFileSync(archivePath));
  const files = [];
  for (let offset = 0; offset + 512 <= archive.length;) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const readText = (start, length) =>
      header.subarray(start, start + length).toString('utf8').replace(/\0.*$/, '');
    const name = readText(0, 100);
    const prefix = readText(345, 155);
    const size = Number.parseInt(readText(124, 12).trim() || '0', 8);
    files.push(prefix ? `${prefix}/${name}` : name);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

function readTarGzFile(archivePath, target) {
  const archive = gunzipSync(readFileSync(archivePath));
  for (let offset = 0; offset + 512 <= archive.length;) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const readText = (start, length) =>
      header.subarray(start, start + length).toString('utf8').replace(/\0.*$/, '');
    const name = readText(0, 100);
    const prefix = readText(345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const size = Number.parseInt(readText(124, 12).trim() || '0', 8);
    const contentOffset = offset + 512;
    if (fullName === target) {
      return archive.subarray(contentOffset, contentOffset + size).toString('utf8');
    }
    offset = contentOffset + Math.ceil(size / 512) * 512;
  }
  return null;
}

function workspaceDependencies(manifest) {
  const unresolved = [];
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, specifier] of Object.entries(manifest[field] ?? {})) {
      if (typeof specifier === 'string' && specifier.startsWith('workspace:')) {
        unresolved.push(`${field}.${name}=${specifier}`);
      }
    }
  }
  return unresolved;
}

function localEntryTargets(manifest) {
  const targets = [];
  const add = (label, value) => {
    if (typeof value === 'string' && (label !== 'exports' || value.startsWith('.'))) {
      targets.push([label, value]);
    }
  };
  const walkExports = (value) => {
    if (typeof value === 'string') {
      add('exports', value);
    } else if (value && typeof value === 'object') {
      for (const child of Object.values(value)) walkExports(child);
    }
  };

  add('main', manifest.main);
  add('types', manifest.types);
  if (typeof manifest.bin === 'string') {
    add('bin', manifest.bin);
  } else if (manifest.bin && typeof manifest.bin === 'object') {
    for (const [name, target] of Object.entries(manifest.bin)) add(`bin.${name}`, target);
  }
  walkExports(manifest.exports);
  return targets;
}

function packedTargetExists(files, target) {
  const normalized = target.replace(/^\.\//, '');
  if (!normalized.includes('*')) return files.includes(normalized);
  const pattern = new RegExp(
    `^${normalized.split('*').map((part) =>
      part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+')}$`,
  );
  return files.some((file) => pattern.test(file));
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageRoot = path.join(root, 'packages');
const packageDirs = readdirSync(packageRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join(packageRoot, entry.name))
  .filter((dir) => {
    try { readFileSync(path.join(dir, 'package.json')); return true; } catch { return false; }
  });

const failures = [];
const packed = [];
for (const dir of packageDirs) {
  const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const relative = path.relative(root, dir);
  const proprietary = manifest.name === '@syndatis-agent/syndatis';

  if (proprietary) {
    if (manifest.private !== true) failures.push(`${relative}: proprietary package must be private`);
    if (manifest.license !== 'UNLICENSED') failures.push(`${relative}: proprietary package must be UNLICENSED`);
    continue;
  }

  if (manifest.license !== 'MIT') failures.push(`${relative}: publishable package must use MIT`);
  if (manifest.private === true) failures.push(`${relative}: publishable package must not be private`);

  // A VS Code extension ships as a .vsix built by vsce, never through npm, so
  // `pnpm pack` and an npm `files` allowlist say nothing about what it
  // distributes. Worse, vsce refuses to package at all when a `files`
  // property coexists with .vscodeignore — which is exactly how the
  // extension went unpackageable for weeks while this gate stayed green.
  // Validate it with the tool that produces its artifact instead, applying
  // the same forbidden-file rules to that listing.
  if (typeof manifest.engines?.vscode === 'string') {
    if (Array.isArray(manifest.files)) {
      failures.push(`${relative}: a VS Code extension must not declare npm "files" — vsce refuses to package alongside .vscodeignore`);
    }
    if (!existsSync(path.join(dir, '.vscodeignore'))) {
      failures.push(`${relative}: VS Code extension needs a .vscodeignore (vsce ignores npm "files")`);
      continue;
    }
    try {
      const listing = execFileSync(
        'pnpm',
        ['exec', 'vsce', 'ls', '--no-dependencies'],
        { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const files = listing.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const forbidden = files.filter((file) =>
        /(^|\/)(?:src|test|tests|coverage|node_modules|\.turbo)(?:\/|$)|(?:^|\/)\.env(?:\.|$)|\.tsbuildinfo$|\.map$|(?:^|\/)(?:debug|secret)[^/]*$/i.test(file));
      if (forbidden.length > 0) {
        failures.push(`${relative}: vsix would contain forbidden files: ${forbidden.join(', ')}`);
      }
      if (!files.includes('package.json')) failures.push(`${relative}: vsix omitted package.json`);
      if (!files.includes('LICENSE')) failures.push(`${relative}: vsix omitted the MIT LICENSE text`);
      for (const [label, target] of localEntryTargets(manifest)) {
        if (!packedTargetExists(files, target)) {
          failures.push(`${relative}: ${label} target is absent from vsix: ${target}`);
        }
      }
      packed.push(`${manifest.name}: ${files.length} files (vsix)`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.push(`${relative}: vsce listing failed: ${detail}`);
    }
    continue;
  }

  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    failures.push(`${relative}: publishable package needs an explicit files allowlist`);
    continue;
  }

  try {
    const packDir = mkdtempSync(path.join(tmpdir(), 'syndatis-pack-'));
    try {
      execFileSync(
        'pnpm',
        ['pack', '--pack-destination', packDir],
        {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, npm_config_ignore_scripts: 'true' },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const archive = readdirSync(packDir).find((file) => file.endsWith('.tgz'));
      if (!archive) throw new Error('pnpm pack produced no archive');
      const archivePath = path.join(packDir, archive);
      const files = listTarGz(archivePath)
        .map((file) => file.replace(/^package\//, ''));
      const packedManifestText = readTarGzFile(archivePath, 'package/package.json');
      if (!packedManifestText) throw new Error('pack omitted package.json');
      const packedManifest = JSON.parse(packedManifestText);
      const unresolved = workspaceDependencies(packedManifest);
      if (unresolved.length > 0) {
        failures.push(`${relative}: packed manifest contains unresolved workspace dependencies: ${unresolved.join(', ')}`);
      }
      const forbidden = files.filter((file) =>
        /(^|\/)(?:test|tests|coverage|node_modules)(?:\/|$)|(?:^|\/)\.env(?:\.|$)|\.tsbuildinfo$|(?:^|\/)(?:debug|secret)[^/]*$/i.test(file));
      if (forbidden.length > 0) {
        failures.push(`${relative}: pack contains forbidden files: ${forbidden.join(', ')}`);
      }
      if (!files.includes('package.json')) failures.push(`${relative}: pack omitted package.json`);
      if (!files.includes('LICENSE')) failures.push(`${relative}: pack omitted the MIT LICENSE text`);
      for (const [label, target] of localEntryTargets(packedManifest)) {
        if (!packedTargetExists(files, target)) {
          failures.push(`${relative}: ${label} target is absent from pack: ${target}`);
        }
      }
      const startScript = packedManifest.scripts?.start;
      if (typeof startScript === 'string') {
        if (/\b(?:pnpm|npx|tsx|ts-node)\b/.test(startScript)) {
          failures.push(`${relative}: packed start script depends on a package-manager or development runner: ${startScript}`);
        }
        const nodeTarget = /^node\s+(\.\/?[^\s]+)$/.exec(startScript)?.[1];
        if (nodeTarget && !packedTargetExists(files, nodeTarget)) {
          failures.push(`${relative}: packed start script target is absent: ${nodeTarget}`);
        }
      }
      packed.push(`${manifest.name}: ${files.length} files`);
    } finally {
      rmSync(packDir, { recursive: true, force: true });
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    failures.push(`${relative}: pnpm pack validation failed: ${detail}`);
  }
}

if (failures.length > 0) {
  console.error('Publish checks failed:\n' + failures.map((failure) => `- ${failure}`).join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Publish checks passed (${packed.length} publishable packages; proprietary package excluded).`);
  for (const line of packed) console.log(`- ${line}`);
}
