/**
 * What the repository's checks share: the workspace packages, the license
 * rules they follow, and reading a packed tarball.
 */
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

/** The private, unlicensed package that never ships. */
export const PROPRIETARY_PACKAGE = '@syndatis-agent/syndatis';

/**
 * Packages that are applications, not npm libraries: they ship as a bundle
 * (a Tauri window, a web app) or not at all, so they may be `private` and are
 * not packed for npm.
 */
export const APPLICATION_PACKAGES = new Set([
  '@syndatis-agent/desktop',
  '@syndatis-agent/server-manager',
  '@syndatis-agent/testbench',
]);

/** Every directory under `packages/` with a package.json, read. */
export function listPackages(root) {
  const packagesDir = path.join(root, 'packages');
  return fs.readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(packagesDir, entry.name, 'package.json')))
    .map((entry) => {
      const dir = path.join(packagesDir, entry.name);
      const manifestPath = path.join(dir, 'package.json');
      return {
        dirName: entry.name,
        dir,
        relative: path.relative(root, dir),
        manifestPath,
        manifest: JSON.parse(fs.readFileSync(manifestPath, 'utf8')),
      };
    });
}

/** The proprietary package, by its name or by its directory, so a rename of either still counts. */
export function isProprietary(pkg) {
  return pkg.manifest.name === PROPRIETARY_PACKAGE || pkg.dirName === 'syndatis';
}

/** A package that may be private and is not published to npm. */
export function isApplication(pkg) {
  return APPLICATION_PACKAGES.has(pkg.manifest.name);
}

/**
 * The license rules: the proprietary package is private and UNLICENSED;
 * every other package is MIT, and only an application may be private.
 */
export function licenseFailures(pkg) {
  const failures = [];
  const where = pkg.relative;
  if (isProprietary(pkg)) {
    if (pkg.manifest.private !== true) failures.push(`${where}: proprietary package must be private`);
    if (pkg.manifest.license !== 'UNLICENSED') failures.push(`${where}: proprietary package must be UNLICENSED`);
    return failures;
  }
  if (pkg.manifest.license !== 'MIT') failures.push(`${where}: public package must use the MIT license`);
  if (pkg.manifest.private === true && !isApplication(pkg)) {
    failures.push(`${where}: a library package must not be private (only ${[...APPLICATION_PACKAGES].join(', ')} may be)`);
  }
  return failures;
}

/** The files of a `.tgz` (ustar) archive, by name, with their contents. */
export function readTarGz(archivePath) {
  const archive = gunzipSync(fs.readFileSync(archivePath));
  const files = new Map();
  for (let offset = 0; offset + 512 <= archive.length;) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const readText = (start, length) => header.subarray(start, start + length).toString('utf8').replace(/\0.*$/, '');
    const name = readText(0, 100);
    const prefix = readText(345, 155);
    const size = Number.parseInt(readText(124, 12).trim() || '0', 8);
    const contentOffset = offset + 512;
    files.set(prefix ? `${prefix}/${name}` : name, archive.subarray(contentOffset, contentOffset + size));
    offset = contentOffset + Math.ceil(size / 512) * 512;
  }
  return files;
}
