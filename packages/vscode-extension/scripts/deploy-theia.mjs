#!/usr/bin/env node
/**
 * Deploy the built extension into a local Theia installation.
 *
 * Theia's `PluginVsCodeDirectoryHandler` accepts a plain directory with a
 * `package.json` at its root, so there's no need to zip a .vsix and no
 * `DuplicateExtensionError` to work around when redeploying the same
 * version — we just replace the directory in place.
 *
 * Usage:  node scripts/deploy-theia.mjs [--dir <deployedPlugins path>]
 *
 * Restart the backend afterwards to pick it up:
 *   systemctl --user restart theia-server
 */
import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const dirArg = process.argv.indexOf('--dir');
const deployedPlugins =
  dirArg !== -1 && process.argv[dirArg + 1]
    ? resolve(process.argv[dirArg + 1])
    : join(homedir(), '.theia', 'deployedPlugins');

const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
const target = join(deployedPlugins, `${manifest.publisher}.${manifest.name}@${manifest.version}`);

await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });

// Copy the runtime payload explicitly rather than the whole of dist/ — that
// directory also accumulates .vsix archives and source maps, which have no
// business inside a deployed plugin.
const payload = [
  'package.json',
  'README.md',
  'media',
  join('dist', 'extension.js'),
  join('dist', 'webview'),
];

for (const entry of payload) {
  await cp(join(packageRoot, entry), join(target, entry), {
    recursive: true,
    force: true,
  }).catch((err) => {
    if (err.code !== 'ENOENT') throw err;
  });
}

console.log(`Deployed to ${target}`);
console.log('Restart Theia to load it:  systemctl --user restart theia-server');
