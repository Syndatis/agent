import { JSONSchema } from 'openai/lib/jsonschema';

import { LLMAgent } from '../classes/LLMAgent.js';
import { LLMExecutor, Response } from '../classes/LLMExecutor.js';
import { convertToMarkdown } from '../lib/fileConverter.js';

type StructuredOutputSchema = {
  name: string, 
  schema: JSONSchema
}

export default class StructurizingAgent extends LLMAgent {

  
  protected schema: StructuredOutputSchema;
  protected executionPrompt: string | undefined;

  constructor(executor: LLMExecutor, schema: StructuredOutputSchema) {
    super(executor, 'StructurizingAgent');
    this.schema = schema;
    if (!schema) {
      throw new Error('Schema is required for StructurizingAgent');
    }
  }

  public setExecutionPrompt(prompt: string): void {
    this.executionPrompt = prompt;
  }

  async execute(input: Record<string, unknown>): Promise<Response> {
    this.getExecutor().clearFiles();
    let contentRef = '';

    try {
      // Validate input
      if (!input.url && !(input.filename && input.file)) {
        throw new Error('Invalid input: must provide either "url" or both "filename" and "file"');
      }

      if (input.url) {
        const parsedUrl = new URL(input.url as string);
        const pathname = parsedUrl.pathname;
        let filename = pathname.substring(pathname.lastIndexOf("/") + 1);
        if (filename.trimStart() === '') {
          filename = 'index.html';
        }
        if (!filename.includes(".")) {
          filename = filename + ".html";
        }
        // Fetch URL content using node-fetch
        const response = await fetch(input.url as string);
        if (!response.ok) {
          throw new Error(`Failed to fetch URL: ${response.status} ${response.statusText}`);
        }
        const content = await response.text();
        // The prompt names the file as attached: `<name>.md` once converted.
        if (input.toMarkdown) {
          const markdown = await convertToMarkdown(filename, content, true);
          contentRef = `${filename}.md`;
          await this.getExecutor().addFile(contentRef, Buffer.from(markdown));
        } else {
          contentRef = filename;
          await this.getExecutor().addFile(contentRef, Buffer.from(content));
        }
      }
      else if (input.filename && input.file) {
        // Add base64 file
        const filename = input.filename as string;
        const fileContent = input.file as string;
        await this.getExecutor().addFile(filename, Buffer.from(fileContent, 'base64'));
        contentRef = filename;
      }
      
      // Set structured output
      this.getExecutor().setStructuredOutput(this.schema);
      
      const prompt = this.executionPrompt ?? `Analyze ${contentRef} and extract structured data according to the provided schema. Return the structured data in JSON format.`;
      return await this.getExecutor().execute(prompt);
    } catch (error) {
      // Handle specific error types
      if (error instanceof Error) {
        if (error.message.includes('ECONNREFUSED') || error.message.includes('ETIMEDOUT')) {
          throw new Error(`Network failure: ${error.message}`);
        }
      }
      throw new Error(`Content processing error: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }
}