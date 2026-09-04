import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.{test,spec}.ts'],
  },
  resolve: {
    alias: {
      // `vscode` is injected by the extension host and cannot be resolved
      // outside it, so importing any extension-host module would fail at
      // load. The stub lets those modules be imported and their pure logic
      // tested. See test/stubs/vscode.ts.
      vscode: path.resolve(here, 'test/stubs/vscode.ts'),
    },
  },
});
