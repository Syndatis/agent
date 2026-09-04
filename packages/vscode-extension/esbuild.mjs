/**
 * Bundles the extension into three artefacts:
 *
 *   dist/extension.js       — extension host (Node/CJS, `vscode` external)
 *   dist/webview/session.js — session panel UI  (browser IIFE)
 *   dist/webview/forms.js   — config form UI    (browser IIFE)
 *
 * The webview bundles are plain DOM code with no framework: they are loaded
 * by a CSP that permits only our own nonce'd script, and every byte of
 * network traffic happens on the extension-host side, so the UI layer only
 * ever speaks `postMessage`.
 */
import { build, context } from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  minify: production,
  sourcemap: !production,
  logLevel: 'info',
};

/** @type {import('esbuild').BuildOptions[]} */
const targets = [
  {
    ...common,
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.js',
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    // Provided by the plugin host, never bundled.
    external: ['vscode'],
  },
  {
    ...common,
    entryPoints: ['src/webview/session/main.ts'],
    outfile: 'dist/webview/session.js',
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
  },
  {
    ...common,
    entryPoints: ['src/webview/forms/main.ts'],
    outfile: 'dist/webview/forms.js',
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
  },
  {
    ...common,
    entryPoints: ['src/webview/style.css'],
    outfile: 'dist/webview/style.css',
  },
];

if (watch) {
  const contexts = await Promise.all(targets.map((t) => context(t)));
  await Promise.all(contexts.map((c) => c.watch()));
  console.log('[esbuild] watching…');
} else {
  await Promise.all(targets.map((t) => build(t)));
}
