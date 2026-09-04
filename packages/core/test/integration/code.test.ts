import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { DOCKER_IMAGES, isDockerAvailable } from '../../src/lib/dockerUtils.js';
import { runPythonCodeInContainer } from '../../src/tools/code.js';

const RUN_DOCKER_TESTS = process.env.SYNDATIS_RUN_DOCKER_TESTS === '1';

describe.runIf(RUN_DOCKER_TESTS)('runPythonCodeInContainer (requires Docker daemon)', () => {
  vi.setConfig({ testTimeout: 30000 });

  let tempDir: string;

  beforeAll(async () => {
    if (!(await isDockerAvailable())) {
      throw new Error('SYNDATIS_RUN_DOCKER_TESTS=1, but Docker is not available');
    }
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'syndatis-docker-code-'));
  });

  afterAll(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('runs simple Python code and returns output', async () => {
    const logsBuffer = await runPythonCodeInContainer(
      DOCKER_IMAGES.PYTHON_SANDBOX,
      'print("Hello from container")',
      tempDir,
    );

    expect(logsBuffer.toString('utf-8')).toContain('Hello from container');
  });
});
