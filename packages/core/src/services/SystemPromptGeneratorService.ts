import type { LLMExecutor } from '../classes/LLMExecutor.js';
import { MCPClientWrapper } from '../classes/MCPClientWrapper.js';
import type { ConnectionConfig } from '../types/connection.js';

import { ConnectionService } from './ConnectionService.js';

/**
 * Service for generating system prompts using LLMExecutor
 * Provides intelligent prompt generation with tool integration and connection management
 */
export class SystemPromptGeneratorService {
  private static readonly GENERATION_TIMEOUT = 300000; // 300 seconds = 5 minutes
  private static readonly MAX_PROMPT_LENGTH = 8192; // Conservative limit for most models

  // Template for generating system prompts
  private static readonly SYSTEM_PROMPT_GENERATION_TEMPLATE = `
You are an expert system prompt engineer. Your task is to create a highly effective system prompt for an AI assistant based on the user's requirements.

User Requirements:
{{USER_QUERY}}

Available Tools:
{{TOOL_DESCRIPTIONS}}

Please generate a comprehensive system prompt that:
1. Clearly defines the assistant's role and capabilities
2. Incorporates all available tools effectively
3. Provides clear guidelines for tool usage
4. Sets appropriate boundaries and constraints
5. Includes best practices for the specific domain
6. Uses clear, professional language

The generated prompt should be ready to use as-is for an AI assistant.

Generate only the system prompt content, without any additional commentary or formatting.`;

  /**
   * Main method for generating system prompts
   * @param query - User query describing the desired persona/system prompt
   * @param connectionConfig - Connection configuration for the LLM
   * @param mcpServers - Optional list of MCP server names to include tools from
   * @returns Promise resolving to the generated system prompt
   */
  static async generateSystemPrompt(
    query: string,
    connectionConfig: ConnectionConfig,
    mcpServers?: string[]
  ): Promise<string> {
    try {
      // Validate inputs
      if (!query?.trim()) {
        throw new Error('Query is required and cannot be empty');
      }

      if (!connectionConfig) {
        throw new Error('Connection configuration is required');
      }

      // Get tool descriptions if MCP servers are specified
      let toolDescriptions = '';
      if (mcpServers && mcpServers.length > 0) {
        toolDescriptions = await this.getToolDescriptions(mcpServers);
      }

      // Create LLM executor for generation
      const executor = await this.createGeneratorExecutor(connectionConfig);

      // Build the generation prompt
      const generationPrompt = this.buildPromptFromQuery(query, toolDescriptions);

      // Execute the generation
      const response = await this.executeWithTimeout(
        executor.execute(generationPrompt),
        this.GENERATION_TIMEOUT
      );

      if (!response?.content) {
        throw new Error('No content received from LLM generation');
      }

      // Extract and optimize the system prompt
      const systemPrompt = this.extractSystemPromptFromResponse(response.content);
      const optimizedPrompt = this.optimizePromptForGeneration(systemPrompt);

      // Validate the generated prompt
      const validation = this.validateGeneratedPrompt(optimizedPrompt);
      if (!validation.isValid) {
        console.warn('Generated prompt validation warnings:', validation.issues);
      }

      return optimizedPrompt;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to generate system prompt: ${message}`);
    }
  }

  /**
   * Build the LLM prompt for system prompt generation
   * @param query - User query describing requirements
   * @param toolDescriptions - Formatted tool descriptions
   * @returns Complete generation prompt
   */
  static buildPromptFromQuery(query: string, toolDescriptions?: string): string {
    let prompt = this.SYSTEM_PROMPT_GENERATION_TEMPLATE.replace('{{USER_QUERY}}', query);

    if (toolDescriptions) {
      prompt = prompt.replace('{{TOOL_DESCRIPTIONS}}', toolDescriptions);
    } else {
      prompt = prompt.replace('{{TOOL_DESCRIPTIONS}}', 'No tools available');
    }

    return prompt;
  }

  /**
   * Extract the actual system prompt from LLM response
   * @param response - Raw LLM response content
   * @returns Extracted system prompt
   */
  static extractSystemPromptFromResponse(response: string): string {
    if (!response?.trim()) {
      throw new Error('Response content is empty');
    }

    // Clean up common formatting artifacts
    let cleaned = response.trim();

    // Remove markdown code blocks if present
    cleaned = cleaned.replace(/^```[\w]*\n?/gm, '').replace(/```\n?$/gm, '');

    // Remove excessive whitespace
    cleaned = cleaned.replace(/\n{3,}/g, '\n\n');

    // Ensure the prompt starts appropriately
    if (!cleaned.toLowerCase().includes('you are') && !cleaned.toLowerCase().includes('act as')) {
      // Add a default opening if missing
      cleaned = `You are ${cleaned}`;
    }

    return cleaned;
  }

  /**
   * Get tool descriptions from MCP servers
   * @param mcpServers - List of MCP server names
   * @returns Promise resolving to formatted tool descriptions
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
   * @param tools - Tool data from MCP servers
   * @returns Formatted tool descriptions string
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
   * Combine user query with tool descriptions
   * @param query - Original user query
   * @param toolDescriptions - Formatted tool descriptions
   * @returns Combined query with tool context
   */
  static appendToolDescriptionsToQuery(query: string, toolDescriptions: string): string {
    return `${query}\n\nAvailable Tools:\n${toolDescriptions}`;
  }

  /**
   * Create LLMExecutor instance for a specific connection
   * @param connectionConfig - Connection configuration
   * @returns Promise resolving to configured LLMExecutor
   */
  static async createGeneratorExecutor(connectionConfig: ConnectionConfig): Promise<LLMExecutor> {
    try {
      // Use the ConnectionService to create the executor - this centralizes provider logic
      const executor = await ConnectionService.createExecutor(connectionConfig);

      // Override with generation-specific settings
        executor.setParams({
          temperature: 0.7,
          max_completion_tokens: this.MAX_PROMPT_LENGTH,
          top_p: 0.9
        });

      return executor;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to create generator executor: ${message}`);
    }
  }

  /**
   * Validate connection suitability for prompt generation
   * @param connectionConfig - Connection configuration to validate
   * @returns Promise resolving to validation result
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
   * Test connection viability for prompt generation
   * @param connectionConfig - Connection configuration to test
   * @returns Promise resolving to test result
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
        const supportedProviders = ['openai', 'openai-compatible', 'mistral', 'ollama', 'lmstudio'];

        if (!supportedProviders.includes(provider)) {
          return {
            success: false,
            error: `Provider '${provider}' is not supported for prompt generation`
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
   * Optimize generated prompts for clarity and effectiveness
   * @param systemPrompt - Raw generated system prompt
   * @returns Optimized system prompt
   */
  static optimizePromptForGeneration(systemPrompt: string): string {
    if (!systemPrompt?.trim()) {
      return systemPrompt;
    }

    let optimized = systemPrompt.trim();

    // Ensure proper capitalization
    optimized = optimized.charAt(0).toUpperCase() + optimized.slice(1);

    // Add period if missing
    if (!optimized.endsWith('.') && !optimized.endsWith('!') && !optimized.endsWith('?')) {
      optimized += '.';
    }

    // Remove excessive whitespace
    optimized = optimized.replace(/\n{3,}/g, '\n\n');

    // Ensure reasonable length
    if (optimized.length > this.MAX_PROMPT_LENGTH) {
      optimized = optimized.substring(0, this.MAX_PROMPT_LENGTH - 3) + '...';
    }

    return optimized;
  }

  /**
   * Validate generated prompts for completeness and clarity
   * @param systemPrompt - Generated system prompt to validate
   * @returns Validation result with validity status and issues
   */
  static validateGeneratedPrompt(systemPrompt: string): { isValid: boolean; issues: string[] } {
    const issues: string[] = [];

    if (!systemPrompt?.trim()) {
      issues.push('System prompt is empty');
      return { isValid: false, issues };
    }

    const prompt = systemPrompt.trim();

    // Check minimum length
    if (prompt.length < 50) {
      issues.push('System prompt is too short (minimum 50 characters recommended)');
    }

    // Check for role definition
    const hasRoleDefinition = /\b(you are|act as|your role is)\b/i.test(prompt);
    if (!hasRoleDefinition) {
      issues.push('System prompt should clearly define the AI\'s role');
    }

    // Check for reasonable length
    if (prompt.length > this.MAX_PROMPT_LENGTH) {
      issues.push(`System prompt is too long (${prompt.length} characters, max ${this.MAX_PROMPT_LENGTH})`);
    }

    // Check for clarity indicators
    const hasClearInstructions = /\b(should|must|always|never)\b/i.test(prompt);
    if (!hasClearInstructions) {
      issues.push('System prompt should contain clear instructions or guidelines');
    }

    return {
      isValid: issues.length === 0,
      issues
    };
  }

  /**
   * Suggest improvements for generated prompts
   * @param systemPrompt - Generated system prompt to analyze
   * @returns Promise resolving to array of improvement suggestions
   */
  static async suggestPromptImprovements(systemPrompt: string): Promise<string[]> {
    const suggestions: string[] = [];

    if (!systemPrompt?.trim()) {
      return ['System prompt is empty - provide a meaningful prompt to analyze'];
    }

    const validation = this.validateGeneratedPrompt(systemPrompt);

    // Add suggestions based on validation issues
    for (const issue of validation.issues) {
      switch (true) {
        case issue.includes('too short'):
          suggestions.push('Consider adding more specific instructions and guidelines');
          break;
        case issue.includes('role'):
          suggestions.push('Add a clear role definition (e.g., "You are a helpful assistant...")');
          break;
        case issue.includes('too long'):
          suggestions.push('Consider breaking down the prompt into more focused sections');
          break;
        case issue.includes('instructions'):
          suggestions.push('Add specific behavioral guidelines and constraints');
          break;
        default:
          suggestions.push(issue);
      }
    }

    // General improvement suggestions
    if (!systemPrompt.includes('example')) {
      suggestions.push('Consider adding examples of expected behavior');
    }

    if (!systemPrompt.includes('error') && !systemPrompt.includes('mistake')) {
      suggestions.push('Consider adding guidelines for error handling and correction');
    }

    return suggestions;
  }

  /**
   * Execute a promise with timeout
   * @param promise - Promise to execute
   * @param timeoutMs - Timeout in milliseconds
   * @returns Promise that resolves/rejects based on the original promise or timeout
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