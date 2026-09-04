import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import PythonSandbox from '../../src/classes/PythonSandbox';
import { isDockerAvailable, isDockerImageAvailable, DOCKER_IMAGES } from '../../src/lib/dockerUtils';

const RUN_DOCKER_TESTS = process.env.SYNDATIS_RUN_DOCKER_TESTS === '1';

describe.runIf(RUN_DOCKER_TESTS)('PythonSandbox', () => {
  let sandbox: PythonSandbox;
  let mountDir: string;

  beforeAll(async () => {
    if (!await isDockerAvailable()) {
      throw new Error('SYNDATIS_RUN_DOCKER_TESTS=1, but Docker is not available');
    }

    if (!await isDockerImageAvailable(DOCKER_IMAGES.PYTHON_SANDBOX)) {
      throw new Error(`Docker image ${DOCKER_IMAGES.PYTHON_SANDBOX} is not available`);
    }

    mountDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syndatis-python-sandbox-'));
    fs.writeFileSync(path.join(mountDir, 'hello.txt'), 'Hello from file!');
    fs.writeFileSync(
      path.join(mountDir, 'script.py'),
      'import sys\nprint("Script arg:", sys.argv[1])\nprint(open("hello.txt").read())',
    );
    sandbox = new PythonSandbox(DOCKER_IMAGES.PYTHON_SANDBOX, mountDir, '/mnt');
    await sandbox.start();
  }, 60000);

  afterAll(async () => {
    if (sandbox?.isStarted()) await sandbox.close();
    if (mountDir) fs.rmSync(mountDir, { recursive: true, force: true });
  }, 60000);

  it('executes a shell command', async () => {
    const command = 'ls /mnt';
    const output = await sandbox.executeShellCommand(command);
    expect(output).toContain('hello.txt');
    expect(output).toContain('script.py');
  }, 30000);

  it('executes a Python script', async () => {
    const script = 'print("Hello from Python!")';
    const output = await sandbox.executePythonScript(script);
    expect(output).toContain('Hello from Python!');
  }, 30000);

  it('executes a mounted Python file with arguments and reads a file', async () => {
    const cmd = 'python /mnt/script.py testarg';
    const output = await sandbox.executeShellCommand(cmd);
    expect(output).toContain('Script arg: testarg');
    expect(output).toContain('Hello from file!');
  }, 30000);
});
