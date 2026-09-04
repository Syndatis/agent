import type { LLMExecutor } from '../classes/LLMExecutor.js';
import { MCPClientWrapper } from '../classes/MCPClientWrapper.js';
import type { ConnectionConfig } from '../types/connection.js';
import type { StateGraphConfig } from '../types/state-machine.js';
import { isStateGraphConfig, isStateType } from '../types/state-machine.js';

import { ConnectionService } from './ConnectionService.js';

/**
 * Service for generating state machine configurations using LLMExecutor
 * Provides intelligent state machine generation with ability-based tool filtering and provider integration
 */
export class StateMachineGeneratorService {
  private static readonly GENERATION_TIMEOUT = 300000; // 300 seconds = 5 minutes
  private static readonly MAX_CONFIG_LENGTH = 32768; // Generous limit for complex state machines

  // Template for generating state machine configurations
  private static readonly STATE_MACHINE_GENERATION_TEMPLATE = `
You are an expert state machine engineer. Your task is to create a highly effective state machine configuration based on the user's requirements.

User Requirements:
{{USER_QUERY}}

JSON Schema for State Machine Configuration:
{{SCHEMA_DEFINITION}}

Available State Types:
{{STATE_TYPE_DESCRIPTIONS}}

Available Provider Types:
{{PROVIDER_TYPE_DESCRIPTIONS}}

Available Abilities for Tool Filtering:
{{ABILITY_DESCRIPTIONS}}

Available Tools from MCP Servers:
{{TOOL_DESCRIPTIONS}}

Please generate a comprehensive state machine configuration that:
1. Meets all the user's requirements
2. Uses appropriate state types for each part of the workflow
3. Specifies abilities for tool filtering (e.g., "file:read", "shell:exec")
4. Uses providers (rest/executable/expression) for data operations
5. Includes all necessary transitions between states
6. Follows state machine best practices
7. Is syntactically valid JSON that conforms to the provided schema

The generated configuration should be ready to use as-is for a state machine agent.

Generate only the JSON configuration, without any additional commentary or formatting.`;

  /**
   * Main method for generating state machine configurations
   * @param query - User query describing the desired state machine
   * @param connectionConfig - Connection configuration for the LLM
   * @param mcpServers - Optional list of MCP server names to include tools from
   * @returns Promise resolving to the generated state machine configuration
   */
  static async generateStateMachine(
    query: string,
    connectionConfig: ConnectionConfig,
    mcpServers?: string[]
  ): Promise<StateGraphConfig> {
    try {
      // Validate inputs
      if (!query?.trim()) {
        throw new Error('Query is required and cannot be empty');
      }

      if (!connectionConfig) {
        throw new Error('Connection configuration is required');
      }

      // Get state machine schema
      const schemaDefinition = await this.getStateMachineSchema();

      // Get descriptions of state types
      const stateTypeDescriptions = this.getStateTypeDescriptions();

      // Get descriptions of provider types
      const providerTypeDescriptions = this.getProviderTypeDescriptions();

      // Get ability descriptions
      const abilityDescriptions = await this.getAbilityDescriptions(mcpServers);

      // Get tool descriptions if MCP servers are specified
      let toolDescriptions = '';
      if (mcpServers && mcpServers.length > 0) {
        toolDescriptions = await this.getToolDescriptions(mcpServers);
      }

      // Create LLM executor for generation
      const executor = await this.createGeneratorExecutor(connectionConfig);

      // Build the generation prompt
      const generationPrompt = this.buildPromptFromQuery(
        query,
        schemaDefinition,
        stateTypeDescriptions,
        providerTypeDescriptions,
        abilityDescriptions,
        toolDescriptions
      );

      // Execute the generation
      const response = await this.executeWithTimeout(
        executor.execute(generationPrompt),
        this.GENERATION_TIMEOUT
      );

      if (!response?.content) {
        throw new Error('No content received from LLM generation');
      }

      // Extract and optimize the state machine configuration
      const stateMachineConfig = this.extractStateMachineFromResponse(response.content);
      const optimizedConfig = this.optimizeConfigForGeneration(stateMachineConfig);

      // Validate the generated configuration
      const validation = this.validateGeneratedConfig(optimizedConfig);
      if (!validation.isValid) {
        console.warn('Generated state machine configuration validation warnings:', validation.issues);
      }

      return optimizedConfig;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to generate state machine: ${message}`);
    }
  }

  /**
   * Build the LLM prompt for state machine generation
   */
  static buildPromptFromQuery(
    query: string,
    schemaDefinition: string,
    stateTypeDescriptions: string,
    providerTypeDescriptions: string,
    abilityDescriptions: string,
    toolDescriptions?: string
  ): string {
    let prompt = this.STATE_MACHINE_GENERATION_TEMPLATE
      .replace('{{USER_QUERY}}', query)
      .replace('{{SCHEMA_DEFINITION}}', schemaDefinition)
      .replace('{{STATE_TYPE_DESCRIPTIONS}}', stateTypeDescriptions)
      .replace('{{PROVIDER_TYPE_DESCRIPTIONS}}', providerTypeDescriptions)
      .replace('{{ABILITY_DESCRIPTIONS}}', abilityDescriptions);

    if (toolDescriptions) {
      prompt = prompt.replace('{{TOOL_DESCRIPTIONS}}', toolDescriptions);
    } else {
      prompt = prompt.replace('{{TOOL_DESCRIPTIONS}}', 'No tools available');
    }

    return prompt;
  }

  /**
   * Get the state machine schema definition
   */
  static async getStateMachineSchema(): Promise<string> {
    try {
      // Import the schema file
      const schema = await import('../state-machine.schema.json', { with: { type: 'json' } });
      return JSON.stringify(schema.default, null, 2);
    } catch (error) {
      console.error('Error loading state machine schema:', error);
      return 'Error loading schema - schema may not be available';
    }
  }

  /**
   * Get descriptions of the 6 available state types
   */
  static getStateTypeDescriptions(): string {
    return `
## SimpleTask
An LLM-powered state that performs a task with specific abilities.
- **prompt**: Task instructions with \${paramName} substitution
- **abilities**: Required abilities for tool filtering (e.g., ["file:read", "file:write"])
- **transitions**: Available transitions to other states

## Foreach
Iterates over a collection from a provider.
- **collectionProvider**: Provider that returns an array to iterate
- **iteratorParam**: Parameter name for the current item
- **indexParam**: Optional parameter name for current index
- **repeatTransition**: State to go to for each iteration
- **finishTransition**: State to go to when done

## Decision
Branches execution based on conditions (auto) or LLM choice (manual).
- **mode**: "auto" for condition-based, "manual" for LLM decision
- **decisionProvider**: Provider for auto mode (returns value to evaluate)
- **decisionPrompt**: Prompt for manual mode
- **transitions**: Available transitions with optional conditions

## HumanInTheLoop
Pauses execution and waits for human input.
- **prompt**: Message shown to user
- **options**: Available choices with labels and transitions
- **defaultOption**: Option selected on timeout
- **notifications**: Channels to notify when waiting

## Operation
Requires the LLM to call a specific tool with required parameters.
- **prompt**: Task instructions
- **requiredTransition**: Name of the required tool/transition
- **requiredParams**: Parameters the LLM must provide
- **targetState**: State to transition to after operation

## Subagent
Launches another workflow from the registry as a child agent. Useful for
encapsulating reusable sub-flows.
- **workflowId**: ID of the workflow in ~/.synagent/workflows/
- **connectionId**: Optional override; when absent the parent executor is reused
- **inputMappings**: { childParam: "expression evaluated against parent params" }
- **returnParams**: List of child param names to copy back into the parent
- **outputMappings**: Optional rename map { childParam: parentParam }
- **targetState**: State to transition to once the child completes

## End
Terminal state that finalizes the workflow.
- **outputParams**: Parameters to include in final output
- **successMessage**: Message shown on completion
`;
  }

  /**
   * Get descriptions of available provider types
   */
  static getProviderTypeDescriptions(): string {
    return `
## REST API Provider
Makes HTTP requests to external APIs.
{
  "type": "rest",
  "url": "https://api.example.com/data/\${id}",
  "method": "GET",
  "headers": { "Authorization": "Bearer \${token}" },
  "responseMapping": "$.data.items"
}

## Executable Provider
Runs shell commands or scripts.
{
  "type": "executable",
  "command": "npm",
  "args": ["run", "lint", "\${filename}"],
  "outputParser": "json"
}

## Expression Provider
Evaluates JavaScript expressions (sandboxed by default).
{
  "type": "expression",
  "expression": "params.get('items').filter(i => i.active)",
  "trusted": false
}
`;
  }

  /**
   * Get ability descriptions from MCP servers
   */
  static async getAbilityDescriptions(mcpServers?: string[]): Promise<string> {
    // Standard abilities that are commonly available
    let descriptions = `
## Standard Ability Patterns
- file:read - Reading files
- file:write - Writing/creating files
- file:search - Searching for files
- shell:exec - Executing shell commands
- http:request - Making HTTP requests
- db:query - Database queries
- db:write - Database writes

Abilities use hierarchical naming with colons (e.g., "file:read").
Use wildcards for broader access (e.g., "file:*" for all file operations).
`;

    if (mcpServers && mcpServers.length > 0) {
      descriptions += `\n## MCP Server Abilities\n`;
      descriptions += `The following MCP servers are available: ${mcpServers.join(', ')}\n`;
      descriptions += `Tools from these servers will be filtered based on the abilities you specify.\n`;
    }

    return descriptions;
  }

  /**
   * Extract the actual state machine configuration from LLM response
   */
  static extractStateMachineFromResponse(response: string): StateGraphConfig {
    if (!response?.trim()) {
      throw new Error('Response content is empty');
    }

    // Clean up common formatting artifacts
    let cleaned = response.trim();

    // Try to extract JSON from code blocks
    const jsonMatch = cleaned.match(/```(?:json)?\s*({.*?})\s*```/s);
    if (jsonMatch && jsonMatch[1]) {
      cleaned = jsonMatch[1];
    }

    try {
      // Parse as JSON
      const parsed = JSON.parse(cleaned);
      return parsed;
    } catch (parseError) {
      // If JSON parsing fails, try to find JSON-like content
      const jsonLikeMatch = cleaned.match(/{.*}/s);
      if (jsonLikeMatch) {
        try {
          const parsed = JSON.parse(jsonLikeMatch[0]);
          return parsed;
        } catch {
          throw new Error(`Unable to parse response as JSON: ${parseError instanceof Error ? parseError.message : String(parseError)}`);
        }
      } else {
        throw new Error(`Unable to parse response as JSON: ${parseError instanceof Error ? parseError.message : String(parseError)}`);
      }
    }
  }

  /**
   * Get tool descriptions from MCP servers
   */
  static async getToolDescriptions(mcpServers: string[]): Promise<string> {
    try {
      if (!mcpServers || mcpServers.length === 0) {
        return 'No tools available';
      }

      const mcpWrapper = new MCPClientWrapper(mcpServers);
      await mcpWrapper.initializeClients();

      const allTools: Array<{
        serverName: string;
        tools: Array<{
          name: string;
          description?: string;
          parameters: Array<{
            name: string;
            type: string;
            description?: string;
            required: boolean;
          }>;
        }>;
      }> = [];

      for (const serverName of mcpServers) {
        const tools = mcpWrapper.getToolsForServer(serverName);
        if (tools && tools.length > 0) {
          allTools.push({
            serverName,
            tools: tools.map(tool => ({
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters || []
            }))
          });
        }
      }

      await mcpWrapper.close();

      return this.formatToolDescriptionsForPrompt(allTools);
    } catch (error) {
      console.error('Error fetching tool descriptions from MCP servers:', error);
      return 'Error loading tools - tools may not be available';
    }
  }

  /**
   * Format tool descriptions for inclusion in generation prompt
   */
  static formatToolDescriptionsForPrompt(tools: Array<{
    serverName: string;
    tools: Array<{
      name: string;
      description?: string;
      parameters: Array<{
        name: string;
        type: string;
        description?: string;
        required: boolean;
      }>;
    }>;
  }>): string {
    if (!tools || tools.length === 0) {
      return 'No tools available';
    }

    let formatted = '';

    for (const server of tools) {
      formatted += `\n## ${server.serverName} Tools\n`;

      for (const tool of server.tools) {
        formatted += `\n**${tool.name}**`;
        if (tool.description) {
          formatted += `: ${tool.description}`;
        }
        formatted += '\n';

        if (tool.parameters && tool.parameters.length > 0) {
          formatted += 'Parameters:\n';
          for (const param of tool.parameters) {
            const required = param.required ? ' (required)' : ' (optional)';
            formatted += `  - ${param.name}: ${param.type}${required}`;
            if (param.description) {
              formatted += ` - ${param.description}`;
            }
            formatted += '\n';
          }
        }
        formatted += '\n';
      }
    }

    return formatted.trim();
  }

  /**
   * Create LLMExecutor instance for a specific connection
   */
  static async createGeneratorExecutor(connectionConfig: ConnectionConfig): Promise<LLMExecutor> {
    try {
      // Use the ConnectionService to create the executor - this centralizes provider logic
      const executor = await ConnectionService.createExecutor(connectionConfig);

     // Override with generation-specific settings
        executor.setParams({
          temperature: 0.7,
          max_completion_tokens: this.MAX_CONFIG_LENGTH,
          top_p: 0.9
        });

      return executor;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to create generator executor: ${message}`);
    }
  }

  /**
   * Validate connection suitability for state machine generation
   */
  static async validateConnectionForGeneration(connectionConfig: ConnectionConfig): Promise<boolean> {
    try {
      const testResult = await this.testConnectionForGeneration(connectionConfig);
      return testResult.success;
    } catch (error) {
      console.error('Connection validation failed:', error);
      return false;
    }
  }

  /**
   * Test connection viability for state machine generation
   */
  static async testConnectionForGeneration(
    connectionConfig: ConnectionConfig
  ): Promise<{ success: boolean; error?: string }> {
    try {
      // Use the existing connection service test method
      const result = await ConnectionService.testConnection(connectionConfig);

      // Additional validation for generation suitability
      if (result.success) {
        const provider = connectionConfig.provider.toLowerCase();
        const supportedProviders = ['openai', 'openai-compatible', 'anthropic', 'mistral', 'ollama', 'lmstudio'];

        if (!supportedProviders.includes(provider)) {
          return {
            success: false,
            error: `Provider '${provider}' is not supported for state machine generation`
          };
        }
      }

      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { success: false, error: message };
    }
  }

  /**
   * Optimize generated state machine configuration for clarity and effectiveness
   */
  static optimizeConfigForGeneration(stateMachineConfig: StateGraphConfig): StateGraphConfig {
    if (!stateMachineConfig) {
      return stateMachineConfig;
    }

    // Ensure required fields have defaults
    if (!stateMachineConfig.version) {
      stateMachineConfig.version = '1.0.0';
    }

    if (!stateMachineConfig.defaultHistoryMode) {
      stateMachineConfig.defaultHistoryMode = 'retain';
    }

    return stateMachineConfig;
  }

  /**
   * Validate generated state machine configuration for completeness and correctness
   */
  static validateGeneratedConfig(stateMachineConfig: StateGraphConfig): { isValid: boolean; issues: string[] } {
    const issues: string[] = [];

    if (!stateMachineConfig) {
      issues.push('State machine configuration is empty');
      return { isValid: false, issues };
    }

    // Use the type guard for validation
    if (!isStateGraphConfig(stateMachineConfig)) {
      issues.push('Configuration does not match StateGraphConfig schema');
    }

    // Check for required top-level properties
    if (!stateMachineConfig.name) {
      issues.push('Configuration must have a "name" property');
    }

    if (!stateMachineConfig.version) {
      issues.push('Configuration must have a "version" property');
    }

    if (!stateMachineConfig.initialState) {
      issues.push('Configuration must have an "initialState" property');
    }

    if (!stateMachineConfig.states || !Array.isArray(stateMachineConfig.states)) {
      issues.push('Configuration must have a "states" array');
    }

    // Validate states
    if (stateMachineConfig.states && Array.isArray(stateMachineConfig.states)) {
      const stateNames = new Set<string>();
      let hasEndState = false;

      for (const state of stateMachineConfig.states) {
        if (!state.name) {
          issues.push('All states must have a "name" property');
        } else {
          if (stateNames.has(state.name)) {
            issues.push(`Duplicate state name: ${state.name}`);
          }
          stateNames.add(state.name);
        }

        // Cast state to any for validation to avoid type narrowing issues
        const stateAny = state as any;

        if (!stateAny.type) {
          issues.push(`State "${stateAny.name ?? 'unknown'}" must have a "type" property`);
        } else {
          if (!isStateType(stateAny.type)) {
            issues.push(`State "${stateAny.name ?? 'unknown'}" has invalid type: ${stateAny.type}`);
          }
          if (stateAny.type === 'End') {
            hasEndState = true;
          }
        }

        if (!stateAny.description) {
          issues.push(`State "${stateAny.name ?? 'unknown'}" should have a "description" property`);
        }
      }

      // Check initial state exists
      if (stateMachineConfig.initialState && !stateNames.has(stateMachineConfig.initialState)) {
        issues.push(`Initial state "${stateMachineConfig.initialState}" does not exist`);
      }

      // Check for End state
      if (!hasEndState) {
        issues.push('Configuration should have at least one End state');
      }
    }

    return {
      isValid: issues.length === 0,
      issues
    };
  }

  /**
   * Suggest improvements for generated state machine configurations
   */
  static async suggestConfigImprovements(stateMachineConfig: StateGraphConfig): Promise<string[]> {
    const suggestions: string[] = [];

    if (!stateMachineConfig) {
      return ['State machine configuration is empty - provide a meaningful configuration to analyze'];
    }

    const validation = this.validateGeneratedConfig(stateMachineConfig);

    // Add suggestions based on validation issues
    for (const issue of validation.issues) {
      suggestions.push(issue);
    }

    // Additional improvement suggestions
    if (stateMachineConfig.states && Array.isArray(stateMachineConfig.states)) {
      // Check for error handling
      const hasErrorHandling = stateMachineConfig.states.some(state => state.errorTransition);
      if (!hasErrorHandling) {
        suggestions.push('Consider adding errorTransition to states for better error handling');
      }

      // Check for timeout configuration
      const hasTimeout = stateMachineConfig.timeout || stateMachineConfig.states.some(state => state.timeout);
      if (!hasTimeout) {
        suggestions.push('Consider adding timeout configuration to prevent runaway executions');
      }

      // Check SimpleTask states have abilities
      for (const state of stateMachineConfig.states) {
        if (state.type === 'SimpleTask') {
          const simpleTask = state as any;
          if (!simpleTask.abilities || simpleTask.abilities.length === 0) {
            suggestions.push(`SimpleTask "${state.name}" should specify abilities for tool filtering`);
          }
        }
      }
    }

    return suggestions;
  }

  /**
   * Execute a promise with timeout
   */
  private static async executeWithTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(new Error(`Operation timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      promise
        .then((result) => {
          clearTimeout(timeoutId);
          resolve(result);
        })
        .catch((error) => {
          clearTimeout(timeoutId);
          reject(error);
        });
    });
  }
}
