/**
 * Interactive REPL session for the Syndatis CLI.
 *
 * Uses terminal-kit for proper TUI support with scrollable output history.
 * Runs in normal terminal mode (not fullscreen) to ensure inputField works correctly.
 *
 * Slash commands: /agent, /model, /cwd, /v, /status, /help, /quit
 */

import chalk from 'chalk';
import inquirer from 'inquirer';
import termkit from 'terminal-kit';

import { attachNativePlugins } from '../commands/chat.js';
import type { ChatOptions, ChatResult, AgentType } from '../types/index.js';

import { ClaudeCodeRunner } from './claude-code-runner.js';
import { selectExecutor } from './connection-picker.js';
import { OpenCodeRunner } from './opencode-runner.js';
import {
  setReasoningVisibility,
  StreamingRenderer,
  shouldShowReasoning,
} from './streaming-renderer.js';


interface AgentRunner {
  run(options: ChatOptions): Promise<ChatResult>;
}

export class InteractiveSession {
  private currentAgent: AgentType = 'claude-code';
  private runners: Map<AgentType, AgentRunner> = new Map();

  private cwd: string | undefined;
  private model: string | undefined;
  private verbose: boolean = true;
  private serverUrl: string | undefined;
  private providerId: string | undefined;
  private modelId: string | undefined;
  private nativePlugins: string[] | undefined;

  private coreExecutor: any | undefined;
  private initialPrompt: string | undefined;

  private term: any;
  private outputLines: string[] = [];
  private maxHistory: number = 500;

  constructor(options?: Partial<InteractiveSessionOptions>) {
    this.term = termkit.terminal;

    if (options?.agentType) this.currentAgent = options.agentType;
    if (options?.cwd) this.cwd = options.cwd;
    if (options?.model) this.model = options.model;
    if (options?.verbose !== undefined) this.verbose = options.verbose;
    if (options?.serverUrl) this.serverUrl = options.serverUrl;
    if (options?.providerId) this.providerId = options.providerId;
    if (options?.modelId) this.modelId = options.modelId;
    if (options?.nativePlugins) this.nativePlugins = options.nativePlugins;
    if (options?.initialPrompt) this.initialPrompt = options.initialPrompt;

    if (this.nativePlugins && this.nativePlugins.length > 0 && this.currentAgent !== 'core') {
      // Plugins only attach to the core executor; warn the user once.
      // (claude-code / opencode have their own tool systems.)
       
      console.error(chalk.yellow(
        `Warning: --plugin is only honoured by the 'core' agent; ignoring for '${this.currentAgent}'.`,
      ));
    }
  }

  async start(): Promise<void> {
    this.term.hideCursor(true);
    this.term.grabInput(false);
    process.on('SIGINT', () => this.shutdown());

    this.printWelcome();

    if (this.initialPrompt) {
      await this.sendToAgent(this.initialPrompt);
      this.initialPrompt = undefined;
    }

    await this.inputLoop();
    this.shutdown();
  }

  private shutdown(): void {
    this.term.hideCursor(false);
    this.term.grabInput(false);
    this.term.processExit(0);
  }

  private addOutput(line: string): void {
    const maxWidth = this.term.width || 120;
    const lines = this.wrapText(line, maxWidth);
    
    for (const l of lines) {
      this.outputLines.push(l);
      this.term(l + '\n');
    }

    while (this.outputLines.length > this.maxHistory) {
      this.outputLines.shift();
    }
  }

  private wrapText(text: string, maxWidth: number): string[] {
    const lines: string[] = [];
    const rawLines = text.split('\n');
    
    for (const line of rawLines) {
      if (line.length <= maxWidth) {
        lines.push(line);
      } else {
        const words = line.split(' ');
        let current = '';
        for (const word of words) {
          if ((current + word).length > maxWidth) {
            lines.push(current);
            current = word;
          } else {
            current = current ? current + ' ' + word : word;
          }
        }
        if (current) lines.push(current);
      }
    }
    
    return lines;
  }

  private printWelcome(): void {
    this.addOutput('');
    this.addOutput(chalk.cyan('╭─────────────────────────────────────────────╮'));
    this.addOutput(chalk.cyan('│') + chalk.bold('  Syndatis CLI — Interactive Mode             ') + chalk.cyan('│'));
    this.addOutput(chalk.cyan('│') + ('  Type a prompt to chat with the active agent ') + chalk.cyan('│'));
    this.addOutput(chalk.cyan('│') + ('  /help for commands, /quit to exit           ') + chalk.cyan('│'));
    this.addOutput(chalk.cyan('╰─────────────────────────────────────────────╯'));
    this.addOutput('');
    this.addOutput(`  Agent: ${chalk.bold.green(this.agentLabel(this.currentAgent))}${this.model ? (` (${this.model})`) : ''}`);
    if (this.cwd) this.addOutput(`  CWD: ${(this.cwd)}`);
    this.addOutput(`  Verbose: ${this.verbose ? chalk.green('on') : ('off')} ${('(/v to toggle)')}`);
    this.addOutput('');
    this.addOutput(('  💡 Tip: /agent switches agents with optional summary handoff.'));
    this.addOutput('');
  }

  private agentLabel(type: AgentType): string {
    switch (type) {
      case 'claude-code': return 'claude-code';
      case 'opencode': return 'opencode';
      case 'core': return 'core';
    }
  }

  private async inputLoop(): Promise<void> {
    while (true) {
      this.renderPrompt();

      let input: string;
      try {
        const result = await this.term.inputField({
          default: '',
          cancelable: true,
        }).promise;
        
        if (result === undefined) {
          this.shutdown();
          return;
        }
        input = result;
      } catch {
        this.shutdown();
        return;
      }

      const trimmed = input.trim();
      if (!trimmed) continue;

      if (trimmed.startsWith('/')) {
        const result = await this.handleCommand(trimmed);
        if (result === 'quit') return;
        continue;
      }

      await this.sendToAgent(trimmed);
    }
  }

  private renderPrompt(): void {
    const agentLabel = this.agentLabel(this.currentAgent);
    const modelLabel = this.model ? ` ${(this.model)}` : '';
    const verboseLabel = this.verbose ? '' : (' quiet');
    const prompt = `${chalk.cyan('❯')} ${chalk.bold(agentLabel)}${modelLabel}${verboseLabel} ${('›')} `;
    this.term(prompt);
  }

  private async generateSessionSummary(agentType: AgentType): Promise<string | null> {
    this.addOutput(('  Generating session summary...'));

    const runner = this.getOrCreateRunner(agentType);
    const summaryPrompt = `Please provide a BRIEF summary (2-3 sentences max) of:
1. What we've been working on
2. Key context the next agent should know
3. Any open tasks or next steps

Be concise but include important details like file paths, goals, and decisions made.`;

    const chatOptions: ChatOptions = {
      agentType,
      prompt: summaryPrompt,
      cwd: this.cwd,
      model: this.model,
      verbose: false,
      quiet: true,
      onOutput: () => {},
    };

    try {
      const result = await runner.run(chatOptions);
      if (result.success && result.resultText) {
        return result.resultText.length > 500 
          ? result.resultText.substring(0, 497) + '...' 
          : result.resultText;
      }
    } catch { /* ignore */ }

    return null;
  }

  private async handleCommand(input: string): Promise<'quit' | 'continue'> {
    const parts = input.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const arg = parts.slice(1).join(' ');

    switch (cmd) {
      case '/agent': return this.cmdAgent(arg);
      case '/model': return this.cmdModel(arg);
      case '/cwd': return this.cmdCwd(arg);
      case '/v':
      case '/verbose': return this.cmdVerbose();
      case '/reasoning': return this.cmdReasoning(arg);
      case '/status': return this.cmdStatus();
      case '/help': return this.cmdHelp();
      case '/quit':
      case '/exit':
      case '/q':
        this.addOutput(('\n  Goodbye!\n'));
        return 'quit';
      default:
        this.addOutput(chalk.yellow(`  Unknown command: ${cmd}. Type /help.`));
        return 'continue';
    }
  }

  private async cmdAgent(arg: string): Promise<'continue'> {
    if (!arg) {
      this.addOutput(`  Active agent: ${chalk.bold(this.agentLabel(this.currentAgent))}`);
      this.addOutput(('  Available: claude-code, opencode, core'));
      return 'continue';
    }
    const normalized = arg.trim().toLowerCase() as AgentType;
    if (!['claude-code', 'opencode', 'core'].includes(normalized)) {
      this.addOutput(chalk.red(`  Unknown agent: ${arg}`));
      return 'continue';
    }

    if (normalized !== this.currentAgent) {
      const oldAgent = this.currentAgent;
      this.addOutput('');
      this.addOutput(chalk.cyan('── Agent Switch ──'));
      this.addOutput((`  Switching from ${chalk.bold(this.agentLabel(oldAgent))} to ${chalk.bold(this.agentLabel(normalized))}`));
      this.addOutput('');
      
      this.term.grabInput(false);
      try {
        const choice = await inquirer.prompt({
          type: 'select',
          name: 'handoffType',
          message: 'How should the new agent start?',
          choices: [
            { name: '🔄 Summary handoff (previous agent summarizes context)', value: 'summary' },
            { name: '🆕 Clean session (start fresh)', value: 'clean' },
            { name: '❌ Cancel switch', value: 'cancel' },
          ],
        });

        if (choice.handoffType === 'cancel') {
          this.addOutput(('  Switch cancelled.'));
          return 'continue';
        }

        if (choice.handoffType === 'summary') {
          const summary = await this.generateSessionSummary(oldAgent);
          if (summary) {
            this.addOutput('');
            this.addOutput(('  📋 Summary from previous agent:'));
            this.addOutput((`     "${summary}"`));
            this.addOutput('');
            
            this.currentAgent = normalized;
            this.addOutput(chalk.green(`  ✓ Switched to ${chalk.bold(this.agentLabel(normalized))} with context`));
            
            const handoffPrompt = `Previous agent summary: "${summary}"\n\nPlease continue helping me with this context.`;
            await this.sendToAgent(handoffPrompt);
            return 'continue';
          }
        }

      } finally {
        this.term.grabInput(false);
      }
    }

    this.currentAgent = normalized;
    this.addOutput(chalk.green(`  ✓ Switched to ${chalk.bold(this.agentLabel(normalized))}`));
    return 'continue';
  }

  private cmdModel(arg: string): 'continue' {
    if (!arg) {
      this.addOutput(this.model ? `  Model: ${chalk.bold(this.model)}` : ('  No model set'));
      return 'continue';
    }
    this.model = arg.trim();
    this.addOutput(chalk.green(`  ✓ Model: ${chalk.bold(this.model)}`));
    return 'continue';
  }

  private cmdCwd(arg: string): 'continue' {
    if (!arg) {
      this.addOutput(`  CWD: ${this.cwd ? chalk.bold(this.cwd) : ('(current dir)')}`);
      return 'continue';
    }
    this.cwd = arg.trim();
    this.addOutput(chalk.green(`  ✓ CWD: ${chalk.bold(this.cwd)}`));
    return 'continue';
  }

  private cmdVerbose(): 'continue' {
    this.verbose = !this.verbose;
    this.addOutput(chalk.green(`  ✓ Verbose ${this.verbose ? 'on' : 'off'}`));
    return 'continue';
  }

  private cmdReasoning(arg: string): 'continue' {
    const target = arg.trim().toLowerCase();
    let next: boolean;
    if (target === 'on' || target === 'show') next = true;
    else if (target === 'off' || target === 'hide') next = false;
    else next = !shouldShowReasoning();
    setReasoningVisibility(next);
    this.addOutput(
      chalk.green(`  ✓ Reasoning ${next ? 'shown inline' : 'hidden (thinking indicator stays)'}`),
    );
    return 'continue';
  }

  private cmdStatus(): 'continue' {
    this.addOutput('');
    this.addOutput(`  Agent:   ${chalk.bold(this.agentLabel(this.currentAgent))}`);
    this.addOutput(`  Model:   ${this.model ?? ('(default)')}`);
    this.addOutput(`  CWD:     ${this.cwd ?? ('(current dir)')}`);
    this.addOutput(`  Verbose: ${this.verbose ? chalk.green('on') : ('off')}`);

    const claudeRunner = this.runners.get('claude-code') as ClaudeCodeRunner | undefined;
    if (claudeRunner?.sessionId) {
      this.addOutput(`  CC Session: ${(claudeRunner.sessionId)}`);
      this.addOutput(`  CC Cost:    ${('$' + claudeRunner.totalCostUsd.toFixed(4))}`);
    }
    const ocRunner = this.runners.get('opencode') as OpenCodeRunner | undefined;
    if (ocRunner?.sessionId) {
      this.addOutput(`  OC Session: ${(ocRunner.sessionId)}`);
    }
    this.addOutput('');
    return 'continue';
  }

  private cmdHelp(): 'continue' {
    this.addOutput('');
    this.addOutput(chalk.cyan('  Commands:'));
    this.addOutput(`  ${chalk.bold('/agent [type]')}        Switch agent (with optional summary handoff)`);
    this.addOutput(`  ${chalk.bold('/model [name]')}        Set model`);
    this.addOutput(`  ${chalk.bold('/cwd [path]')}          Set working directory`);
    this.addOutput(`  ${chalk.bold('/v')}                   Toggle verbose`);
    this.addOutput(`  ${chalk.bold('/reasoning [on|off]')}  Show or hide model reasoning (core agent)`);
    this.addOutput(`  ${chalk.bold('/status')}              Show info`);
    this.addOutput(`  ${chalk.bold('/help')}                This help`);
    this.addOutput(`  ${chalk.bold('/quit')}                Exit`);
    this.addOutput('');
    this.addOutput(('  Use your terminal scrollback to view history.'));
    this.addOutput('');
    return 'continue';
  }

  private getOrCreateRunner(type: AgentType): AgentRunner {
    if (!this.runners.has(type)) {
      switch (type) {
        case 'claude-code':
          this.runners.set(type, new ClaudeCodeRunner());
          break;
        case 'opencode':
          this.runners.set(type, new OpenCodeRunner());
          break;
        case 'core':
          this.runners.set(type, { run: async (opts) => this.runCore(opts) });
          break;
      }
    }
    return this.runners.get(type)!;
  }

  private async sendToAgent(prompt: string): Promise<void> {
    const runner = this.getOrCreateRunner(this.currentAgent);

    const chatOptions: ChatOptions = {
      agentType: this.currentAgent,
      prompt,
      cwd: this.cwd,
      model: this.model,
      verbose: this.verbose,
      serverUrl: this.serverUrl,
      providerId: this.providerId,
      modelId: this.modelId,
      onOutput: (line: string) => this.addOutput(line),
    };

    this.addOutput('');

    try {
      const result = await runner.run(chatOptions);
      if (!result.success && result.error) {
        this.addOutput(chalk.red(`  ✗ ${result.error}`));
      }
      this.addOutput('');
    } catch (err) {
      this.addOutput(chalk.red(`  Error: ${err}`));
    }
  }

  private async runCore(options: ChatOptions): Promise<ChatResult> {
    const startTime = Date.now();
    const { prompt } = options;
    if (!prompt) {
      return { success: false, resultText: '', error: 'No prompt', duration: 0 };
    }

    try {
      if (!this.coreExecutor) {
        this.coreExecutor = await selectExecutor({
          beforePrompt: () => this.term.grabInput(false),
          afterPrompt: () => this.term.grabInput(false),
        });
        await attachNativePlugins(this.coreExecutor, this.nativePlugins);
      }

      if (options.systemPrompt) this.coreExecutor.setSystemPrompt(options.systemPrompt);
      if (options.model) this.coreExecutor.setModel(options.model);

      // Render reasoning + tool calls + content inline through the
      // shared streaming renderer. Writes go straight to stdout — the
      // earlier "buffer + replay via addOutput" path double-printed
      // every newline-terminated chunk and left fragmented tail
      // artifacts visible at end-of-turn. Terminal scrollback already
      // preserves the streamed output; the REPL's outputLines history
      // is only used by /v rewrap, which doesn't replay tokens.
      const renderer = new StreamingRenderer(this.coreExecutor, {
        showReasoning: shouldShowReasoning(),
      });
      const response = await renderer.run(prompt);

      return { success: true, resultText: response.content, duration: Date.now() - startTime };
    } catch (error: any) {
      return { success: false, resultText: '', error: error?.message ?? String(error), duration: Date.now() - startTime };
    }
  }
}

export interface InteractiveSessionOptions {
  agentType: AgentType;
  cwd?: string;
  model?: string;
  verbose: boolean;
  serverUrl?: string;
  providerId?: string;
  modelId?: string;
  nativePlugins?: string[];
  initialPrompt?: string;
}
