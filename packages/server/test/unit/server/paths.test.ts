import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { serverPackageDir } from '../../../src/server/paths.js';

const serverPackage = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '');

test('the server package is found from the source and the built layout, whatever the working directory', () => {
  expect(serverPackageDir()).toBe(serverPackage);
  expect(serverPackageDir(join(serverPackage, 'dist', 'src', 'server'))).toBe(serverPackage);
  expect(serverPackageDir(join(serverPackage, 'src', 'server'))).toBe(serverPackage);
});
