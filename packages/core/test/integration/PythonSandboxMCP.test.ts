import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { MCPClientWrapper } from '../../src/classes/MCPClientWrapper.js';
import { isDockerAvailable, isDockerImageAvailable, DOCKER_IMAGES } from '../../src/lib/dockerUtils.js';
import { buildTestMcpConfig, pythonSandboxServer } from '../helpers/testMcpConfig.js';

const RUN_DOCKER_TESTS = process.env.SYNDATIS_RUN_DOCKER_TESTS === '1';

describe.runIf(RUN_DOCKER_TESTS)('PythonSandbox MCP Server', () => {
  let mcpClientWrapper: MCPClientWrapper;
  const serverName = 'python-sandbox-server';
  let mountDir: string;

  beforeAll(async () => {
    if (!await isDockerAvailable()) {
      throw new Error('SYNDATIS_RUN_DOCKER_TESTS=1, but Docker is not available');
    }

    if (!await isDockerImageAvailable(DOCKER_IMAGES.PYTHON_SANDBOX)) {
      throw new Error(`Docker image ${DOCKER_IMAGES.PYTHON_SANDBOX} is not available`);
    }

    mountDir = fs.mkdtempSync(path.join(os.tmpdir(), 'syndatis-python-mcp-'));
    fs.writeFileSync(path.join(mountDir, 'hello.txt'), 'Hello from file!');
    fs.writeFileSync(
      path.join(mountDir, 'script.py'),
      'import sys\nprint("Script arg:", sys.argv[1])\nprint(open("hello.txt").read())',
    );
    mcpClientWrapper = new MCPClientWrapper([serverName]);
    await mcpClientWrapper.initializeClientsFromConfig(
      buildTestMcpConfig(pythonSandboxServer(mountDir)),
    );
  }, 120000);

  afterAll(async () => {
    if (mcpClientWrapper) await mcpClientWrapper.close();
    if (mountDir) fs.rmSync(mountDir, { recursive: true, force: true });
  }, 60000);

  it('executes a shell command via MCP', async () => {
    const command = 'ls /mnt';
    const result: any = await mcpClientWrapper.executeTool(serverName, 'executeShellCommand', { command });
    console.log('Command result:', JSON.stringify(result, null, 2));
    expect(result.content[0].text).toContain('hello.txt');
    expect(result.content[0].text).toContain('script.py');
  }, 30000);

  it('executes a Python script via MCP', async () => {
    const script = 'print("Hello from Python!")';
    const result: any = await mcpClientWrapper.executeTool(serverName, 'executePythonScript', { script });
    console.log('Command result:', JSON.stringify(result, null, 2));
    expect(result.content[0].text).toContain('Hello from Python!');
  }, 30000);

  it('executes a mounted Python file with arguments and reads a file via MCP', async () => {
    const command = 'python /mnt/script.py testarg';
    const result: any = await mcpClientWrapper.executeTool(serverName, 'executeShellCommand', { command });
    console.log('Command result:', JSON.stringify(result, null, 2));
    expect(result.content[0].text).toContain('Script arg: testarg');
    expect(result.content[0].text).toContain('Hello from file!');
  }, 30000);
});
