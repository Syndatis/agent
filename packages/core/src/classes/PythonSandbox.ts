import * as crypto from 'crypto';
import { EventEmitter } from 'events';
// MCPClientWrapper itself won't be passed due to IPC, but its tool data will be.
import * as fs from 'fs';
import * as path from 'path';

import Docker, { Container } from 'dockerode';

import { Tool, ToolParameter } from './LLMExecutor.js';

export default class PythonSandbox {
    private docker: Docker;
    private container?: Container;
    private stream?: NodeJS.ReadWriteStream;
    private image: string;
    private localDir: string;
    private mountPoint: string;
    private shellReady: Promise<void>;
    private shellPrompt = '___PY_SANDBOX_PROMPT___$ ';
    private buffer = '';
    private emitter = new EventEmitter();
    private commandQueue: Promise<string> = Promise.resolve("");
    private started: boolean = false;
    private externalTools: Tool[];
    private commandOutputAccumulator: string = '';
    private isAwaitingCommandOutput: boolean = false;
    private readonly rpcPrefix = "__MCP_RPC_REQUEST__:"; // Define rpcPrefix as a class member
    private readonly rpcNonce = crypto.randomBytes(32).toString('hex');

    constructor(image: string, localDir: string, mountPoint: string, externalTools: Tool[] = []) {
        this.docker = new Docker();
        this.image = image;
        this.localDir = localDir;
        this.mountPoint = mountPoint;
        this.externalTools = externalTools;
        this.shellReady = Promise.resolve();
        // For now, just log the received tools. Later, these will be used.
    }

    public getExternalTools(): Tool[] {
        return this.externalTools;
    }

    async start(): Promise<void> {
        // Generate Python tool stubs and write to a file in the mounted directory
        const pythonToolStubs = this._generatePythonToolStubs();
        const toolsFilePath = path.join(this.localDir, '_mcp_tools_generated.py');
        try {
            fs.writeFileSync(toolsFilePath, pythonToolStubs);
        } catch (error) {
            console.error(`[PythonSandbox] Error writing Python tool stubs file ${toolsFilePath}:`, error);
            // Decide if we should throw or continue without RPC tools
            // For now, let's log and continue, RPC will likely fail in Python.
        }

        this.container = await this.docker.createContainer({
            Image: this.image,
            Cmd: ['/bin/bash', '-i'],
            Tty: true,
            OpenStdin: true,
            StdinOnce: false,
            AttachStdin: true,
            AttachStdout: true,
            AttachStderr: true,
            HostConfig: {
                AutoRemove: true,
                Binds: [`${this.localDir}:${this.mountPoint}`],
            },
            WorkingDir: this.mountPoint,
        });
        await this.container.start();
        await this.container.inspect();
        this.stream = await this.container.attach({
            stream: true,
            stdin: true,
            stdout: true,
            stderr: true,
        });
        this.stream!.setEncoding('utf-8');
        this.stream!.on('error', (err) => {
            console.error('[SANDBOX][STREAM ERROR]', err);
        });
        this.stream!.on('close', () => {
        });
        this.stream!.on('data', (chunk: Buffer | string) => {
            const chunkStr = chunk.toString();
            this.buffer += chunkStr;

            while (this.buffer.includes('\n')) {
                const newlineIndex = this.buffer.indexOf('\n');
                let line = this.buffer.substring(0, newlineIndex);
                this.buffer = this.buffer.substring(newlineIndex + 1); // Consume line and \n

                if (line.endsWith('\r')) { // Normalize line endings
                    line = line.substring(0, line.length - 1);
                }

                if (line.startsWith(this.rpcPrefix)) {
                    this.handleRpcLine(line); // Delegate to new method
                } else if (line.trim() === this.shellPrompt.trim()) {
                    // This line is the prompt itself
                    this.emitter.emit('prompt');
                } else {
                    // This is regular command output
                    if (this.isAwaitingCommandOutput) {
                        this.commandOutputAccumulator += line + '\n';
                    }
                }
            }

            // After the loop, handle prompt if it's in the remaining buffer without a newline
            if (this.buffer.includes(this.shellPrompt)) {
                if (this.isAwaitingCommandOutput) {
                    const promptIdx = this.buffer.indexOf(this.shellPrompt);
                    if (promptIdx > 0) { // Capture any data before the prompt
                        this.commandOutputAccumulator += this.buffer.substring(0, promptIdx);
                    }
                }
                this.emitter.emit('prompt');
                // Consume the prompt and anything before it from the buffer if it was part of output
                const promptIdx = this.buffer.indexOf(this.shellPrompt);
                this.buffer = this.buffer.substring(promptIdx + this.shellPrompt.length);
            }
        });
        this.shellReady = new Promise<void>((resolve) => {
            this.initShell().then(() => resolve());
        });
        await this.shellReady;
        this.started = true;
    }

    isStarted(): boolean {
        return this.started;
    }

    private handleRpcLine(lineWithPrefix: string): void {
        const payloadStr = lineWithPrefix.substring(this.rpcPrefix.length);
        
        // (Keep all existing detailed logging within this 'if' block)
        try {
            const payload = JSON.parse(payloadStr);
            const { id: callId, nonce, tool_name: toolName, args: toolArgs } = payload;

            if (
                nonce !== this.rpcNonce ||
                typeof callId !== 'string' ||
                !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(callId) ||
                typeof toolName !== 'string' ||
                !toolArgs ||
                typeof toolArgs !== 'object' ||
                Array.isArray(toolArgs)
            ) {
                console.error('[PythonSandbox] Rejected unauthenticated or malformed RPC payload.');
                // Do not consume from this.buffer here
                return;
            }
            
            // Asynchronously handle the tool execution
            (async () => {
                const tool = this.externalTools.find(t => t.name === toolName);
                const responseFilePath = path.join(this.localDir, `mcp_rpc_response_${callId}.json`);
                let responsePayload;

                if (!tool || !tool.executor) {
                    responsePayload = { id: callId, error: `Tool ${toolName} not found or executor missing.` };
                } else {
                    try {
                        const result = await tool.executor(toolArgs);
                        responsePayload = { id: callId, result: result };
                    } catch (e: unknown) {
                        console.error(`[PythonSandbox_RPC_EXECUTOR_ERROR] Error executing tool ${toolName} for call ${callId}:`, e);
                        responsePayload = { id: callId, error: e instanceof Error ? e.message : String(e) };
                    }
                }
                try {
                    fs.writeFileSync(responseFilePath, JSON.stringify(responsePayload));
                } catch (writeError: unknown) {
                    console.error(`[PythonSandbox] Error writing RPC response file ${responseFilePath} for call ${callId}:`, writeError);
                    // If writing fails, the Python side will time out.
                }
            })(); // Fire-and-forget async block
            // Do not consume from this.buffer here
        } catch (parseError) {
            console.error('[PythonSandbox] Error parsing RPC request payload:', parseError, 'Payload:', payloadStr);
            // (Potentially add more error handling here if needed)
            // Do not consume from this.buffer here
        }
    }

    private async initShell(): Promise<void> {
        this.sendRaw(`export PS1="${this.shellPrompt}"\n`);
        this.sendRaw('export TERM=dumb\n');
        // A mounted workspace may be owned by the host user while the
        // container runs as root. Suppress __pycache__ so a sandbox run does
        // not leave root-owned directories that the host cannot clean up.
        this.sendRaw('export PYTHONDONTWRITEBYTECODE=1\n');
        // Make generated Python tools available
        // Ensure mountPoint is correctly escaped for the shell command if it can contain special characters.
        // For simplicity, assuming mountPoint is a simple path like '/mnt'.
        const importToolsCommand = `python -c "import sys; sys.path.insert(0, '${this.mountPoint}'); import _mcp_tools_generated; from _mcp_tools_generated import *; print('MCP tools imported.')" || echo "MCP import failed"\n`;
        this.sendRaw(importToolsCommand);
        // We might need to wait for the "MCP tools imported." confirmation or a prompt.
        // For now, adding a small delay similar to existing setup.
        await new Promise(resolve => setTimeout(resolve, 500)); // Wait for shell commands to process
    }

    private _generatePythonToolStubs(): string {
        const pythonLines: string[] = [];
        pythonLines.push('import json');
        pythonLines.push('import os');
        pythonLines.push('import time');
        pythonLines.push('import uuid');
        pythonLines.push('import sys');
        pythonLines.push('');
        pythonLines.push('_MCP_REQUEST_PREFIX = "__MCP_RPC_REQUEST__:"');
        pythonLines.push(`_MCP_NONCE = "${this.rpcNonce}"`);
        // Use this.mountPoint for the path inside the container
        pythonLines.push(`_MCP_RESPONSE_FILE_TPL = "${this.mountPoint}/mcp_rpc_response_{}.json"`);
        pythonLines.push('');
        pythonLines.push('def _mcp_call_tool(tool_name: str, args_dict: dict):');
        pythonLines.push('    call_id = str(uuid.uuid4())');
        pythonLines.push('    request_payload = {"id": call_id, "nonce": _MCP_NONCE, "tool_name": tool_name, "args": args_dict}');
        pythonLines.push('    print(f"{_MCP_REQUEST_PREFIX}{json.dumps(request_payload)}", flush=True)');
        pythonLines.push('    response_file = _MCP_RESPONSE_FILE_TPL.format(call_id)');
        pythonLines.push('    timeout_seconds = 60');
        pythonLines.push('    poll_interval = 0.05');
        pythonLines.push('    start_time = time.time()');
        pythonLines.push('    try:');
        pythonLines.push('        while not os.path.exists(response_file):');
        pythonLines.push('            if time.time() - start_time > timeout_seconds:');
        pythonLines.push('                raise TimeoutError(f"Timeout waiting for response file {response_file} for tool {tool_name}")');
        pythonLines.push('            time.sleep(poll_interval)');
        pythonLines.push('        with open(response_file, "r") as f:');
        pythonLines.push('            response_data = json.load(f)');
        pythonLines.push('    finally:');
        pythonLines.push('        if os.path.exists(response_file):');
        pythonLines.push('            try:');
        pythonLines.push('                os.remove(response_file)');
        pythonLines.push('            except Exception as e:');
        pythonLines.push('                print(f"Error removing response file {response_file}: {e}", file=sys.stderr, flush=True)');
        pythonLines.push('');
        pythonLines.push('    if response_data.get("error"):');
        pythonLines.push('        raise Exception(f"Tool {tool_name} execution failed: {response_data[\'error\']}")');
        pythonLines.push('    result_val = response_data.get("result")');
        pythonLines.push('    if isinstance(result_val, str):');
        pythonLines.push('        try:');
        pythonLines.push('            # First parse: result_val is expected to be a JSON string like {"content":[{"type":"text","text":"..."}]}')
        pythonLines.push('            parsed_outer_result = json.loads(result_val)');
        pythonLines.push('            if isinstance(parsed_outer_result, dict) and "content" in parsed_outer_result and isinstance(parsed_outer_result["content"], list) and len(parsed_outer_result["content"]) > 0:')
        pythonLines.push('                first_content_item = parsed_outer_result["content"][0]');
        pythonLines.push('                if isinstance(first_content_item, dict) and "text" in first_content_item and isinstance(first_content_item["text"], str):');
        pythonLines.push('                    nested_text_json = first_content_item["text"]');
        pythonLines.push('                    try:');
        pythonLines.push('                        # Second parse: the "text" field itself is expected to be JSON')
        pythonLines.push('                        return json.loads(nested_text_json)');
        pythonLines.push('                    except json.JSONDecodeError:');
        pythonLines.push('                        # If nested_text_json is not valid JSON, return it as a plain string')
        pythonLines.push('                        return nested_text_json');
        pythonLines.push('                else:');
        pythonLines.push('                    # Fallback if content[0].text is not a string or structure is unexpected')
        pythonLines.push('                    return parsed_outer_result');
        pythonLines.push('            else:');
        pythonLines.push('                # Fallback if outer structure is not as expected')
        pythonLines.push('                return parsed_outer_result');
        pythonLines.push('        except json.JSONDecodeError:');
        pythonLines.push('            # If result_val itself is not valid JSON, return it as a plain string')
        pythonLines.push('            return result_val');
        pythonLines.push('    # If result_val was not a string to begin with (e.g., already a dict, number, etc.)')
        pythonLines.push('    return result_val');
        pythonLines.push('');

        if (this.externalTools && this.externalTools.length > 0) {
            for (const tool of this.externalTools) {
                const funcName = tool.name;
                const params: ToolParameter[] = tool.parameters || [];
                
                const requiredParams = params.filter(p => p.required);
                const optionalParams = params.filter(p => !p.required);

                const paramSignatureParts: string[] = [];
                requiredParams.forEach(p => paramSignatureParts.push(p.name));
                optionalParams.forEach(p => paramSignatureParts.push(`${p.name}=None`));
                
                pythonLines.push(`def ${funcName}(${paramSignatureParts.join(', ')}):`);
                pythonLines.push('    _args = {}');
                
                params.forEach(p => {
                    if (p.required) {
                        pythonLines.push(`    _args['${p.name}'] = ${p.name}`);
                    } else {
                        pythonLines.push(`    if ${p.name} is not None:`);
                        pythonLines.push(`        _args['${p.name}'] = ${p.name}`);
                    }
                });
                pythonLines.push(`    return _mcp_call_tool("${funcName}", _args)`);
                pythonLines.push('');
            }
        }
        const generatedScript = pythonLines.join('\n');
        return generatedScript;
    }

    private sendRaw(data: string) {
        if (!this.stream) throw new Error('Shell not started');
        this.stream.write(data);
    }

    private async sendCommand(command: string): Promise<string> {
        return this.commandQueue = this.commandQueue.then(() => { // Keep commandQueue for serialization
            return new Promise<string>((resolve) => {
                this.commandOutputAccumulator = '';    // Clear accumulator
                this.isAwaitingCommandOutput = true;  // Start accumulating

                const onPrompt = () => {
                    this.isAwaitingCommandOutput = false; // Stop accumulating
                    // emitter.off is not needed for .once()

                    const output = this.commandOutputAccumulator;

                    // Python -c 'script' usually doesn't echo the command string itself to stdout.
                    // The primary output is from print(). Just trim trailing newlines/whitespace.
                    resolve(output.trimEnd());
                };

                this.emitter.once('prompt', onPrompt);
                this.sendRaw(command + `\n`);
            });
        });
    }

    async executeShellCommand(command: string): Promise<string> {
        return this.sendCommand(command).then(output => output.startsWith('\n') ? output.substring(1) : output);
    }

    async executePythonScript(script: string, args: string[] = []): Promise<string> {
        const SCRIPT_START_MARKER = "___SCRIPT_OUTPUT_START___";
        const SCRIPT_END_MARKER = "___SCRIPT_OUTPUT_END___";

        // Modify userScriptWithMarkers to redirect stderr
        const userScriptWithMarkers = `import sys\nprint("${SCRIPT_START_MARKER}", flush=True)\ntry:\n    # Indent user script\n${script.replace(/^/gm, '    ')}\nexcept Exception as e:\n    import traceback\n    print(traceback.format_exc(), file=sys.stderr)\n# The actual print to stdout for capture happens regardless of try/except for markers\nprint("${SCRIPT_END_MARKER}", flush=True)`;

        // userScriptWithMarkers is already defined and includes the try/except and markers

        const pythonPreamble = `
import sys
sys.path.insert(0, '${this.mountPoint}')
from _mcp_tools_generated import *
`;

        // Concatenate preamble with the user's script (which includes markers and try/except)
        const fullPythonScriptToExecute = pythonPreamble + userScriptWithMarkers;

        // Escape the entire Python script for the shell command line
        // Primarily escape single quotes for the -c '...' part, and backslashes.
        // Backslashes need to become \\\\ (one \ for JS string, then \\ for shell, then \\\\ for Python to see \\)
        // Single quotes ' become '\''
        const escapedFullScriptForShell = fullPythonScriptToExecute
            .replace(/\\/g, '\\\\\\\\') // Escape backslashes for shell and then Python
            .replace(/'/g, "'\\''");   // Escape single quotes for shell

        // Args are not directly used here; if needed, they must be part of the 'script' string.
        const cmd = `python -c '${escapedFullScriptForShell}' ${args.join(' ')} 2>&1`;
        console.error(`[PythonSandbox] Executing cmd (first 200 chars): ${cmd.substring(0,200)}...`);
        
        const rawOutput = await this.sendCommand(cmd);
        console.error(`[PythonSandbox] Raw output from sendCommand (first 300 chars): ${rawOutput.substring(0,300)}...`);

        let processingOutput = rawOutput;
        const commandToStrip = cmd + '\n'; // Command echo usually ends with a newline

        if (rawOutput.startsWith(commandToStrip)) {
            processingOutput = rawOutput.substring(commandToStrip.length);
            console.error(`[PythonSandbox] Command echo stripped. Processing output (first 300 chars): ${processingOutput.substring(0,300)}...`);
        } else {
            console.error(`[PythonSandbox] Command echo NOT stripped. Raw output does not start with expected command. Processing rawOutput directly.`);
        }

        // Use lastIndexOf to find the *actual* start marker, not the one in the echoed command.
        const startIndex = processingOutput.lastIndexOf(SCRIPT_START_MARKER);
        // Search for end marker *after* the start marker.
        const endIndex = startIndex !== -1 ? processingOutput.indexOf(SCRIPT_END_MARKER, startIndex + SCRIPT_START_MARKER.length) : -1;

        console.error(`[PythonSandbox] Marker detection (using lastIndexOf for start): startIndex=${startIndex}, endIndex=${endIndex}`);

        let extractedOutput: string;

        if (startIndex !== -1 && endIndex !== -1) { // No need for startIndex < endIndex as endIndex search starts after startIndex
            extractedOutput = processingOutput.substring(startIndex + SCRIPT_START_MARKER.length, endIndex);
            // Remove leading and trailing newlines that might be introduced by the marker print statements
            if (extractedOutput.startsWith('\n')) {
                extractedOutput = extractedOutput.substring(1);
            }
            if (extractedOutput.endsWith('\n')) {
                extractedOutput = extractedOutput.substring(0, extractedOutput.length - 1);
            }
            console.error(`[PythonSandbox] Markers found. Extracted output (first 200 chars): ${extractedOutput.substring(0,200)}...`);
        } else {
            // If end marker is missing, try to get content after start marker
            if (startIndex !== -1) {
                console.error(`[PythonSandbox] Script end marker not found after start marker. Capturing output after start marker from processingOutput.`);
                extractedOutput = processingOutput.substring(startIndex + SCRIPT_START_MARKER.length);
                if (extractedOutput.startsWith('\n')) {
                    extractedOutput = extractedOutput.substring(1);
                }
            } else {
                console.error(`[PythonSandbox] Script output start marker not found in processingOutput. Fallback to processingOutput. Content (first 200 chars): ${processingOutput.substring(0,200)}...`);
                extractedOutput = processingOutput; // Fallback to processingOutput (which might be rawOutput if stripping failed)
            }
        }

        const result = extractedOutput; // 'result' is the variable returned by the function
        // The NameError check is removed as per instructions.
        return result;
    }

    async close(): Promise<void> {
        if (this.container) {
            try { await this.container.stop(); } catch (e) {
                console.error('[SANDBOX][CLOSE] Error stopping container:', e);
            }
            try { await this.container.remove(); } catch (e) {
                console.error('[SANDBOX][CLOSE] Error removing container:', e);
            }
            this.container = undefined;
            this.stream = undefined;
        }
    }
}
