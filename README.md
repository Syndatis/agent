# LLM Agentic System Documentation

This document provides a comprehensive overview of the LLM Agentic System, its architecture, and its core components.

## Project Structure

The project is a monorepo composed of ten packages, each serving a specific purpose:

### `packages/core`

This is the heart of the system, containing the fundamental classes and logic for creating and managing LLM agents. Its key responsibilities include:

* **Agent and Executor Classes**: Defines the core `LLMExecutor` and `LLMAgent` hierarchies, which provide the foundation for all agentic behavior.
* **State Machine**: Includes the powerful `StateMachineAgent` for creating complex, multi-step agent workflows. For more details, see the [State Machine Agent Design Document](docs/design-document.md).
* **LLM Integration**: Provides a unified interface for interacting with various LLM providers.
* **Tool Management**: Handles the definition, management, and execution of tools that can be used by the agents.
* **File Services**: Manages file-related operations, ensuring that configuration and persona files are stored in a consistent location.
* **Instrumentation**: Provides a system for emitting and consuming events related to agent activity, which is crucial for monitoring and debugging.

### `packages/server`

This package is the single backend for every client (desktop, web, mobile). It is built with Express.js and exposes the entire agent surface through REST + SSE:

* **Config CRUD**: `/api/connections`, `/api/personas`, `/api/mcp-servers` — manage the data that was previously stored locally by the Electron app.
* **Model discovery**: `/api/models/{openai|anthropic|mistral|gemini|lmstudio|ollama|openai-compatible}` — list available models, with provider keys flowing through the `x-provider-api-key` header.
* **Unified agent sessions**: `/api/agent-sessions` with a per-session SSE event stream (`message_user`, `message_assistant`, `token`, `tool_call`, `tool_result`, `state_changed`, `human_input_required`, `progress`, `done`, `error`) covers chat, workflow, and goal-driven agentic sessions through one contract.
* **Chat history**: `/api/chat-history/sessions[/:id]` — persisted transcripts.
* **Prompt & state-machine generators**: `/api/prompts/*`, `/api/state-machines/generate`.
* **Static webapp hosting**: when `packages/server/public/` exists, the server serves the desktop bundle as a webapp with SPA fallback, honouring `WEB_BUNDLE_DIR` as an override.

### `packages/desktop`

A Tauri 2 + Vite + React 19 client that replaced the retired Electron app. The same React bundle ships three ways:

* **Native desktop** (`pnpm tauri dev` / `build`): a Rust shell spawns the Node server as a sidecar on a random free port; the frontend resolves that port via a `get_server_url` Tauri command. No remote server required.
* **Webapp** (`pnpm --filter @syndatis-agent/desktop build:web`): emits into `packages/server/public/`; Express serves it with a `FirstRunSetup` screen for server URL + API key on first load.
* **Android** (`pnpm android:init` then `pnpm android:build`): Tauri 2 Android target; the sidecar is `cfg(desktop)`-gated so mobile always talks to a remote server configured through `FirstRunSetup`. Produces a signed-or-unsigned debug APK at `src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`. On a phone the bundle renders the **mobile shell** (`src/mobile/`): one screen at a time, a session as Chat / Steps / Info tabs with delegations folded into cards, and a microphone in the composer backed by the phone's own speech recogniser through the `speech` Tauri plugin (`src-tauri/plugins/speech`).

The unified `AgentSessionView` replaces the split Chat / RequestPanel / ResponsePanel / WorkflowRunner layout and renders any session type from the SSE event stream. State machine visualisation is integrated via ReactFlow.

### `packages/api-client`

An environment-neutral client foundation shared by the CLI, desktop app, and VS Code extension. It owns common REST response/error handling, the SSE frame decoder, and API wire types while each host injects its own authentication and transport behavior.

### `packages/session-view`

The shared session transcript projection. It folds the server's event stream into UI-neutral entries, tool-call state, subagent run boxes, notices, and optimistic user messages so each frontend renders the same session semantics.

### `packages/testbench`

This package contains a collection of scripts and tools for testing and benchmarking the performance of LLMs and agents. It is used to:

* Verify the functionality of different agent configurations.
* Test the correctness of tool implementations.
* Benchmark the performance of various LLM providers.

### `packages/syndatis`

This private, unlicensed workspace package holds components and integrations specific to Syndatis Ltd. It is deliberately excluded from public publication. Open packages must not import it or refer to its source tree; the boundary is enforced by `pnpm check:boundaries`.

* **Custom Tools and Workflows**: Proprietary BPM integrations and customer-specific workflow assets.
* **Server Extension**: Its optional handler depends only on the stable `@syndatis-agent/server/handlers` export.

### `packages/cli`

A terminal client for running and observing workflows, speaking to the same server backend over HTTP. See `packages/cli/README.md` (or `syndatis-cli --help`) for usage.

### `packages/harness`

Parametrizable development tools (build, lint, file ops, HTTP) that are plugged into workflow definitions rather than invoked by the LLM — not to be confused with MCP tools.

### `packages/vscode-extension`

A publishable VS Code / Theia extension that manages connections, personas, MCP servers, chats, workflows, and iterated workflows against the same REST + SSE server contract as the desktop app.

### `packages/server-manager`

A Tauri 2 tray app that owns the **shared** server on `127.0.0.1:4040` — the one the VS Code extension, the CLI and web clients talk to. The tray icon is coloured by live `GET /api/health` state; the menu starts, restarts and stops the server; a small window manages the API keys in `~/.synagent/api_keys.sqlite`.

A server it did not start shows as *adopted* and is left alone. When one is running, the desktop app joins it instead of spawning its own sidecar, so a session started in VS Code is the same session the desktop window shows.

## Core Classes and Functionalities

The core logic of the agentic system is built around a few key classes.

### `LLMExecutor`

The `LLMExecutor` interface (defined in [`packages/core/src/classes/LLMExecutor.ts`](packages/core/src/classes/LLMExecutor.ts:103)) is the primary component responsible for interacting with the underlying Large Language Models (LLMs). It abstracts the details of specific LLM providers, offering a unified interface for executing prompts, managing tools, and handling message history.

Key responsibilities of the `LLMExecutor` include:

* **Prompt Execution**: Sending prompts to the LLM and receiving responses, with support for both regular and streaming execution.
* **Tool Management**: Adding, removing, and listing available tools that the LLM can use. It also handles the automatic execution of tools when requested by the LLM.
* **Message History**: Maintaining a history of the conversation, including user messages, assistant responses, and tool calls.
* **Parameterization**: Configuring various LLM parameters such as temperature, max tokens, and system prompts.

### `LLMAgent`

The `LLMAgent` abstract class (defined in [`packages/core/src/classes/LLMAgent.ts`](packages/core/src/classes/LLMAgent.ts:14)) serves as the base class for all agents in the system. It builds upon the `LLMExecutor` to provide higher-level agentic capabilities.

Key features of the `LLMAgent` include:

* **Executor Management**: Each agent is associated with an `LLMExecutor` instance, which it uses to interact with the LLM.
* **Rate Limiting**: The agent can be configured with rate limits to control the frequency of LLM API calls.
* **State Management**: The agent can be reset to its initial state, clearing the message history.
* **Looping Execution**: The `performUntilTrue` method allows the agent to repeatedly execute a prompt until a certain condition is met, which is useful for tasks that require iterative refinement.

### `StateMachineAgent`

The `StateMachineAgent` (defined in [`packages/core/src/agents/StateMachineAgent.ts`](packages/core/src/agents/StateMachineAgent.ts:35)) is a powerful implementation of the `LLMAgent` that models agent behavior as a state machine. This allows for the creation of complex, multi-step workflows where the agent transitions between different states based on conditions and LLM responses.

Key concepts in the `StateMachineAgent` include:

* **States**: Each state represents a specific stage in the agent's workflow. States can have their own tools, prompts, and entry/exit actions.
* **Transitions**: Transitions define the paths between states. They can be triggered by conditions, LLM decisions, or errors.
* **State Parameters**: The agent maintains a set of parameters that can be used to store and share information between states.
* **Flexibility**: The state machine can be configured to be fully autonomous, semi-autonomous (requiring user input for some transitions), or fully LLM-driven.

## Technical Details

### TypeScript Configuration

The project uses TypeScript for static typing and modern JavaScript features. The configuration is set up to support the monorepo structure.

* **Base Configuration (`tsconfig.json`)**: The root [`tsconfig.json`](tsconfig.json:1) file defines the base compiler options for all packages. It is configured to use modern ECMAScript features (`ESNext`) and modern package-aware module resolution.

* **Path Aliases**: To simplify imports between packages, the root `tsconfig.json` defines path aliases. For example, `@syndatis-agent/core/*` is mapped to `packages/core/src/*`. This allows for clean and consistent imports across the entire project.

* **Package-Specific Configuration**: Each package has its own `tsconfig.json` file that extends the base configuration. For example, the [`packages/core/tsconfig.json`](packages/core/tsconfig.json:1) file specifies the output directory (`dist`) and the root directory (`src`) for the core package. The `"composite": true` setting is used to enable incremental builds for the project, which can significantly speed up compilation times.

### Testing

The project uses [Vitest](https://vitest.dev/) as its testing framework, configured per-package under `vitest.config.ts`.

* **TypeScript support**: Package-level `check-types` scripts validate source and test configs independently from Vitest, so a skipped or filtered test run cannot hide type errors.
* **Sequential execution**: `poolOptions.threads.singleThread = true` in the server/core configs, so tests do not race against each other over shared LLM/MCP resources.
* **Environment**: Node for backend packages, jsdom for the desktop package's component tests.
* **Coverage**: Unit suites cover the core runtime, server routes and sessions, shared API and transcript packages, desktop rendering, CLI reconnect/auth behavior, VS Code integration helpers, harness tools, and private Syndatis invariants. Live-provider integration suites are separately gated by credentials.

### Desktop Client Details

The `packages/desktop` package is a single React codebase that targets three deployments. The server-URL resolution path is the only environment-specific behaviour:

* **Tauri desktop**: Rust `setup` hook picks a free port, spawns `node packages/server/dist/src/server/main.js` with `PORT` + `AGENT_HANDLERS_CONFIG` env vars, and reaps the child on `RunEvent::Exit`. A `#[tauri::command] get_server_url` hands the URL to the React frontend.
* **Webapp**: the Vite bundle is emitted into `packages/server/public/`; Express mounts it with a `/api`-excluding SPA fallback. `FirstRunSetup` collects the server URL + API key on first load and stores them in `localStorage`.
* **Android**: the sidecar module is gated on `cfg(desktop)` in `src-tauri/src/lib.rs`, so `get_server_url` returns `""` on mobile and the frontend falls through to the same `FirstRunSetup` flow as the webapp. The debug `network_security_config.xml` allows cleartext everywhere (a LAN server is usually plain HTTP on a private address); the release config keeps the baseline HTTPS-only.
* **Requests from Rust on the phone**: inside the Tauri shell on Android/iOS, `src/lib/native-fetch.ts` routes every request through `tauri-plugin-http`, and `src/lib/sse-fetch.ts` reads the session stream from a streaming fetch, so the phone's webview network rules (private-network access, vendor policies) never apply. The API key travels as a header; the server accepts a database key in the header for this.
* **Mobile shell**: `src/lib/surface.ts` decides once per load between the desktop layout and `src/mobile/MobileApp.tsx` — always mobile inside the Tauri shell on Android/iOS, mobile in a browser that is touch-first and narrow, overridable with `?surface=mobile|desktop`. The mobile session view feeds the shared `@syndatis-agent/session-view` projection straight into a compact renderer: reasoning hidden unless switched on, a turn's tool calls behind one pill, each delegation one card that opens the Steps tab (the whole tree, folded). Dictation goes through `src/lib/speech.ts`: the `speech` plugin (Android `SpeechRecognizer`, on-device where offered, `RECORD_AUDIO` requested on first use) inside the app, the Web Speech API in a browser, no microphone button otherwise.

The client talks to the server through `packages/desktop/src/lib/api.ts`, which layers desktop authentication and URL resolution over the environment-neutral REST/SSE primitives in `packages/api-client`.

### LLM Tools

The system supports a variety of tools that can be used by the LLMs to perform actions. These tools are managed by the `LLMExecutor` and can be dynamically added or removed. Some of the available tools include:

* **Web Search**: Tools for searching the web, such as `SearXNGScraper`.
* **File System Access**: Tools for reading and writing files.
* **Code Execution**: Tools for executing code in a sandboxed environment.

### `MCPClientWrapper`

The `MCPClientWrapper` class (defined in [`packages/core/src/classes/MCPClientWrapper.ts`](packages/core/src/classes/MCPClientWrapper.ts:23)) is a crucial component for integrating with external tools and services that adhere to the Model Context Protocol (MCP).

* **Client Management**: It initializes and manages connections to multiple MCP servers, as defined in the `mcp.json` configuration file. A server is either a local process (`"type": "stdio"`, the default, with `command` / `args` / `env`) or a remote endpoint: `"type": "http"` for Streamable HTTP or `"type": "sse"` for the older HTTP+SSE protocol, with a `url` and optional `headers`. `${VAR}` in a URL or header is taken from the environment, so a token need not be written into the file:

  ```json
  {
    "servers": [
      { "name": "fetch", "command": "uvx", "args": ["mcp-server-fetch"] },
      {
        "name": "github",
        "type": "http",
        "url": "https://api.githubcopilot.com/mcp/",
        "headers": { "Authorization": "Bearer ${GITHUB_PAT}" },
        "abilities": { "code:search": ["search_code"] }
      },
      { "name": "legacy-tools", "type": "sse", "url": "http://10.0.0.5:8000/sse" }
    ]
  }
  ```

  An `http` server that only speaks SSE is detected and reached over SSE. The desktop and VS Code MCP server editors offer all three transports, and their Test button says which protocol answered and how many tools the server has, or why it could not connect.
* **Tool Discovery**: It automatically discovers the tools available on each MCP server and makes them available to the `LLMExecutor`.
* **Tool Execution**: It handles the execution of tools on the appropriate MCP server.
* **Python Sandbox Integration**: It provides functionality to prepare and manage a Python sandbox environment, allowing for the secure execution of Python-based tools.

### Persona System

The Persona system allows for the creation of pre-configured agent personalities.

* **Persona Definition**: Personas are defined in JSON files and specify the agent's name, description, system prompt, and the set of tools it has access to.
* **`PersonaExecutorFactory`**: The `PersonaExecutorFactory` class (with tests in [`packages/core/test/unit/PersonaExecutorFactory.test.ts`](packages/core/test/unit/PersonaExecutorFactory.test.ts:1)) is responsible for converting a persona definition into a fully configured `AgentConfig` object, which can then be used to create an agent instance.

### File Management

The `FileService` class (defined in [`packages/core/src/services/FileService.ts`](packages/core/src/services/FileService.ts:5)) provides a centralized way to manage files used by the agentic system.

* **Centralized Directory**: It ensures that all configuration and persona files are stored in a consistent directory (`~/.synagent`).
* **File Provisioning**: It can copy files from a source location to the centralized directory, ensuring that the necessary files are available to the application.

### LLM Instrumentation

The instrumentation system (defined in [`packages/core/src/lib/instrumentation.ts`](packages/core/src/lib/instrumentation.ts:23)) provides a mechanism for monitoring and debugging the behavior of the agents.

* **Event-Based System**: It is an event-based system where different components can emit events related to their activity.
* **Event Types**: It defines a set of `InstrumentationEventType` enums, such as `PromptExecutionStarted`, `ToolCallFinished`, and `AgentResponse`.
* **Compound Instrumentation**: The `CompoundInstrumentation` class allows for multiple instrumentation handlers to be attached, making it possible to log events to the console, send them to a remote server, or store them in a database.
