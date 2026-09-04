import { ChatAgent } from '../../src/classes/ChatAgent';
import { LLMExecutor, Message, Tool } from '../../src/classes/LLMExecutor';
import { MCPClientWrapper } from '../../src/classes/MCPClientWrapper';
import { isDockerAvailable, isDockerImageAvailable, DOCKER_IMAGES } from '../../src/lib/dockerUtils';
import {
  getTestTimeout,
  requireTestExecutor,
  shouldRunIntegrationTests,
} from '../helpers/testConnectionHelper';
import {
  buildTestMcpConfig,
  pythonSandboxServer,
  searxngScraperServer,
  wikipediaScraperServer,
} from '../helpers/testMcpConfig';

const RUN_DOCKER_TESTS = process.env.SYNDATIS_RUN_DOCKER_TESTS === '1';

describe.runIf(shouldRunIntegrationTests() && RUN_DOCKER_TESTS)('PythonSandboxMCPFunctionCalling', () => {
  let mainMcpWrapper: MCPClientWrapper;
  let ipcPort: number;
  let ipcToken: string;
  let externalToolsJsonPath: string;
  let stopIPCProxy: () => Promise<void>;
  let cleanupTemporaryResources: () => Promise<void>;
  let llmExecutor: LLMExecutor;
  let agent: ChatAgent;
  let pythonSandboxServerTools: Tool[] | undefined;

  beforeAll(async () => {
    vi.setConfig({ testTimeout: 120000 }); // 120 seconds

    if (!await isDockerAvailable()) {
      throw new Error('SYNDATIS_RUN_DOCKER_TESTS=1, but Docker is not available');
    }

    if (!await isDockerImageAvailable(DOCKER_IMAGES.PYTHON_SANDBOX)) {
      throw new Error(`Docker image ${DOCKER_IMAGES.PYTHON_SANDBOX} is not available`);
    }

    mainMcpWrapper = new MCPClientWrapper(['python-sandbox-server', 'SearXNGScraper', 'WikipediaScraper']);

    const proxySetup = await mainMcpWrapper.preparePythonSandboxProxyEnvironment();
    ipcPort = proxySetup.ipcPort;
    ipcToken = proxySetup.ipcToken;
    externalToolsJsonPath = proxySetup.externalToolsJsonPath;
    stopIPCProxy = proxySetup.stopIPCProxy;
    cleanupTemporaryResources = proxySetup.cleanupTemporaryResources;

    const envForMCP: Record<string, string> = {
      MCP_EXTERNAL_TOOLS_PATH: externalToolsJsonPath,
      PROXY_IPC_PORT: String(ipcPort),
      PROXY_IPC_TOKEN: ipcToken,
    };

    // Test-local MCP config — does not read ~/.synagent/mcp.json
    const inlineConfig = buildTestMcpConfig(
      pythonSandboxServer(),
      searxngScraperServer(),
      wikipediaScraperServer(),
    );
    await mainMcpWrapper.initializeClientsFromConfig(inlineConfig, undefined, {
      'python-sandbox-server': envForMCP,
    });
    await mainMcpWrapper.finalizeExternalToolsConfigForPythonSandbox(
      externalToolsJsonPath,
      ['SearXNGScraper', 'WikipediaScraper'],
      ['search', 'searchWiki']
    );

    const pythonSandboxClient = mainMcpWrapper.getClients().get('python-sandbox-server');
    if (!pythonSandboxClient || !pythonSandboxClient.transport) {
      throw new Error('Python sandbox client or transport not available for IPC setup.');
    }
    const transport = pythonSandboxClient.transport as any; // Cast to any to access internal properties
    const childProcess = transport._childProcess || transport._process; // Common names for the spawned process

    if (!childProcess) { // stdout/stdin checks might be premature if process itself is null
      throw new Error('Python sandbox child process not found. Cannot set up IPC or log streams.');
    }

    // Log standard output/error from the child process for general debugging
    // This is separate from the TCP IPC mechanism
    if (childProcess.stdout) {
        childProcess.stdout.on('data', (data: Buffer) => {
            console.log(`[PythonSandboxServer STDOUT]: ${data.toString()}`);
        });
    } else {
        console.warn('[TestIPC] Python sandbox child process stdout not available for general logging.');
    }

    if (childProcess && childProcess.stderr) { // Add check for childProcess itself
        childProcess.stderr.on('data', (data: Buffer) => {
            console.log(`[PythonSandboxServer STDERR]: ${data.toString()}`); // Use console.log for consistency
        });
    } else {
        console.log('[TestIPC] Python sandbox child process or its stderr not available for logging.');
    }
    
    pythonSandboxServerTools = mainMcpWrapper.getToolsForServer('python-sandbox-server');
    if (!pythonSandboxServerTools) {
      throw new Error('Python sandbox server tools not found. Ensure python-sandbox-server is defined in mcp.json and running.');
    }
  }, 300000);

  afterAll(async () => {
    if (stopIPCProxy) {
      await stopIPCProxy();
    }
    if (cleanupTemporaryResources) {
      await cleanupTemporaryResources();
    }

    if (mainMcpWrapper) {
      await mainMcpWrapper.close();
    }
    // Manual file and directory cleanup (tempFilePath, tempDir) is now handled by cleanupTemporaryResources
  }, 300000);

  beforeEach(async () => {
    vi.clearAllMocks();

    llmExecutor = await requireTestExecutor();
    llmExecutor.setAutoPerformTool(true);

    if (!pythonSandboxServerTools) {
      throw new Error('pythonSandboxServerTools not initialized in beforeEach. Check beforeAll.');
    }
    pythonSandboxServerTools.forEach(tool => llmExecutor.addTool(tool));

    agent = new ChatAgent(llmExecutor, 'PythonTestAgent');
  });
 
  it('should use Python sandbox to call SearXNG search tool', async () => {
    const systemPrompt = `You have a tool called 'executePythonScript' to run Python code.
Inside this Python environment, functions 'search(query: str)' for web searches and 'searchWiki(query: str)' for Wikipedia are available. No imports are needed.
Your script should be ONLY the function call. For example:
To search the web for 'example query', your script MUST be: search('example query')
To search Wikipedia for 'another topic', your script MUST be: searchWiki('another topic')
To make the function's return value the output of the script, you MUST print it. For example: print(search('example query'))
Provide only the Python code for the script parameter.`;
    const userPrompt = "Use Python to search the web for 'latest AI breakthroughs'.";

    const pythonSandboxClient = mainMcpWrapper.getClients().get('python-sandbox-server');
    expect(pythonSandboxClient).toBeDefined();
    if (!pythonSandboxClient) throw new Error("Python sandbox client not found");

    const executeSpy = vi.spyOn(pythonSandboxClient, 'callTool');
 
    // agent.reset(); // Moved to beforeEach
    agent.getExecutor().addMessage({ role: 'system', content: systemPrompt } as Message);
    // The userPrompt will be the 'message' in agent.execute()
    const response = await agent.execute({ message: userPrompt });

    // Log the script for debugging
    if (executeSpy.mock.calls.length > 0 && executeSpy.mock.calls[0][0] && executeSpy.mock.calls[0][0].arguments) {
      console.log('SearXNG Test - Received script:', executeSpy.mock.calls[0][0].arguments.script);
    }
    
    expect(executeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'executePythonScript',
        arguments: expect.objectContaining({
          script: expect.stringMatching(/search\s*\(\s*['"]latest AI breakthroughs['"]\s*\)/i),
        }),
      })
    );

    console.log('SearXNG Test - LLM Response:', response.content);
    expect(response.content).toMatch(/breakthroughs/i);

    executeSpy.mockRestore();
  }, getTestTimeout());

  it('should use Python sandbox to call Wikipedia search tool', async () => {
    const systemPrompt = `You have a tool called 'executePythonScript' to run Python code.
Inside this Python environment, functions 'search(query: str)' for web searches and 'searchWiki(query: str)' for Wikipedia are available. No imports are needed.
Your script should be ONLY the function call. For example:
To search the web for 'example query', your script MUST be: search('example query')
To search Wikipedia for 'another topic', your script MUST be: searchWiki('another topic')
To make the function's return value the output of the script, you MUST print it. For example: print(searchWiki('another topic'))
Provide only the Python code for the script parameter.`;
    const userPrompt = "Using Python, find information on Wikipedia about 'Large Language Models'.";

    const pythonSandboxClient = mainMcpWrapper.getClients().get('python-sandbox-server');
    expect(pythonSandboxClient).toBeDefined();
    if (!pythonSandboxClient) throw new Error("Python sandbox client not found");

    const executeSpy = vi.spyOn(pythonSandboxClient, 'callTool');
 
    // agent.reset(); // Moved to beforeEach
    agent.getExecutor().addMessage({ role: 'system', content: systemPrompt } as Message);
    // The userPrompt will be the 'message' in agent.execute()
    const response = await agent.execute({ message: userPrompt });

    expect(executeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'executePythonScript',
        arguments: expect.objectContaining({
          script: expect.stringMatching(/searchWiki\s*\(\s*['"]Large Language Models['"]\s*\)/i),
        }),
      })
    );

    console.log('Wikipedia Test - LLM Response:', response.content);
    expect(response.content).toMatch(/Large Language Models/i);

    executeSpy.mockRestore();
  }, getTestTimeout());
});
