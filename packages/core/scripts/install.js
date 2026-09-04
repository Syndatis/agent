import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

import { provisionByName, provisionPersonas } from './provision.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const USER_MCP_DIR = path.join(os.homedir(), '.synagent');

// Create .synagent directory if it doesn't exist
if (!fs.existsSync(USER_MCP_DIR)) {
  fs.mkdirSync(USER_MCP_DIR, { recursive: true, mode: 0o700 });
  console.log(`Created directory: ${USER_MCP_DIR}`);
}

// `--force-overwrite` replaces already-installed personas, prompts and
// workflows with the versions that ship here. Without it, local definitions
// are preserved except for backward-compatible persona schema migrations.
const force = process.argv.includes('--force-overwrite');
if (force) console.log('--force-overwrite: shipped definitions will replace installed ones.');

const personasDir = path.join(USER_MCP_DIR, 'personas');
const promptsDir = path.join(USER_MCP_DIR, 'prompts');
const workflowsDir = path.join(USER_MCP_DIR, 'workflows');
const packagePersonas = path.join(__dirname, '../personas');
const packageWorkflows = path.join(__dirname, '../workflows');

// Personas and their prompts ship side by side in packages/core/personas,
// but they are NOT installed side by side: PersonaService resolves a
// persona's `promptFile` against ~/.synagent/prompts (see
// PersonaService.loadPromptFromFile), so a prompt left next to its JSON
// would never be found and the persona would boot with an empty system
// prompt.
//
// Personas are matched on the id they declare, not their filename — the
// same persona may already be installed under a UI-generated name.
provisionPersonas({ sourceDir: packagePersonas, destDir: personasDir, force });
provisionByName({
  label: 'persona prompt',
  sourceDir: packagePersonas,
  destDir: promptsDir,
  filter: (f) => f.endsWith('.txt'),
  force,
});
provisionByName({
  label: 'workflow file',
  sourceDir: packageWorkflows,
  destDir: workflowsDir,
  filter: (f) => f.endsWith('.json'),
  force,
});
