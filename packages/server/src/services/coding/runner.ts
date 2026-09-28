import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import { query, type Options, type UserDialogRequest, type UserDialogResult } from '@anthropic-ai/claude-agent-sdk';
import { reapChild, withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';
import type { CodingSessionParams, HumanInputOption, SessionEvent } from '@syndatis-agent/session-view';

import { knowledgeMcpBridge, KNOWLEDGE_MCP_NAME, KNOWLEDGE_MCP_TOKEN_ENV, type KnowledgeMcpLease } from '../KnowledgeMcpBridge.js';

import { DEFAULT_CODING_MODELS } from './defaults.js';
import { withClaudeKnowledge } from './knowledge.js';

export interface CodingRun extends CodingSessionParams {
  prompt: string;
  providerSessionId?: string;
  sessionId?: string;
}
export type CodingEmitter = (event: SessionEvent) => void;
export type PermissionRequest = (tool: string, input: Record<string, unknown>) => Promise<boolean>;
/**
 * Ask the user one multiple-choice question and resolve with the chosen
 * option's `name`, or `null` if the turn was aborted/dismissed. Used to relay
 * Claude Code's `AskUserQuestion` tool as a real question instead of a bare
 * allow/deny permission prompt.
 */
export type AskQuestion = (prompt: string, options: HumanInputOption[]) => Promise<string | null>;
export type CodingRunner = (
  run: CodingRun,
  emit: CodingEmitter,
  permission: PermissionRequest,
  signal: AbortSignal,
  askQuestion?: AskQuestion,
) => Promise<void>;

/** The dialog_kind Claude Code emits for the AskUserQuestion tool (v0.3.x). */
const ASK_USER_QUESTION_DIALOG = 'permission_ask_user_question';

export function codexArgs(run: CodingRun, knowledge?: KnowledgeMcpLease): string[] {
  const args = ['exec', '-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="auto_review"', '-c', `sandbox_mode="${run.access ?? 'read-only'}"`];
  if (run.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(run.effort)}`);
  if (knowledge) args.push('-c', `mcp_servers.${KNOWLEDGE_MCP_NAME}={url=${JSON.stringify(knowledge.url)},bearer_token_env_var="${KNOWLEDGE_MCP_TOKEN_ENV}",enabled=true,required=true,startup_timeout_sec=30,tool_timeout_sec=120,default_tools_approval_mode="approve"}`);
  if (run.providerSessionId) args.push('resume', run.providerSessionId);
  args.push('--json');
  args.push('--model', run.model ?? DEFAULT_CODING_MODELS.codex);
  args.push('-');
  return args;
}

export const runCodingAgent: CodingRunner = async (run, emit, permission, signal, askQuestion) => {
  const knowledge = knowledgeMcpBridge.issue({
    sessionId: run.sessionId ?? 'coding-task', provider: run.provider, projectDirectory: run.projectDirectory,
    projectId: run.projectId ?? 'general', taskId: run.taskId ?? `${run.projectId ?? 'general'}:default`,
  }, signal);
  try {
    if (run.provider === 'codex') return await runCodex(run, emit, signal, knowledge);
    return await runClaude(run, emit, permission, signal, knowledge, askQuestion);
  } finally { await knowledge.close(); }
};

/**
 * Turn an AskUserQuestion `request_user_dialog` into one interactive question
 * per asked question and fold the choices back into a permission result the
 * CLI can hand to the tool. Anything else — a dialog kind we did not opt into,
 * a malformed payload, or an aborted turn — resolves to `cancelled`, which is
 * exactly the CLI's own default, so it never does worse than the prior code.
 */
async function askUserQuestionDialog(
  request: UserDialogRequest,
  askQuestion: AskQuestion,
): Promise<UserDialogResult> {
  if (request.dialogKind !== ASK_USER_QUESTION_DIALOG) return { behavior: 'cancelled' };
  const payload = request.payload as { questions?: unknown; permissionResult?: unknown };
  const questions = Array.isArray(payload.questions) ? payload.questions : [];
  if (questions.length === 0) return { behavior: 'cancelled' };

  const answered: unknown[] = [];
  for (let qi = 0; qi < questions.length; qi++) {
    const q = (isRecord(questions[qi]) ? questions[qi] : {}) as {
      question?: unknown; header?: unknown; options?: unknown;
    };
    const rawOptions = Array.isArray(q.options) ? q.options : [];
    const options: HumanInputOption[] = rawOptions.map((o, oi) => ({
      name: `q${qi}o${oi}`,
      label: String((isRecord(o) && o.label) || `Option ${oi + 1}`),
      description: isRecord(o) && o.description ? String(o.description) : undefined,
    }));
    if (options.length === 0) return { behavior: 'cancelled' };
    const header = typeof q.header === 'string' && q.header ? `${q.header}: ` : '';
    const prompt = `${header}${typeof q.question === 'string' ? q.question : 'Choose an option'}`;
    const chosen = await askQuestion(prompt, options);
    if (chosen === null) return { behavior: 'cancelled' };
    const oi = options.findIndex((o) => o.name === chosen);
    // Narrow the question to the option the user picked; the tool formats its
    // `[User answered …]` result from what survives here.
    answered.push({ ...(isRecord(questions[qi]) ? questions[qi] : {}), options: oi >= 0 ? [rawOptions[oi]] : rawOptions });
  }

  const base = isRecord(payload.permissionResult) ? payload.permissionResult : {};
  return { behavior: 'completed', result: { ...base, behavior: 'allow', updatedInput: { questions: answered } } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function runClaude(run: CodingRun, emit: CodingEmitter, permission: PermissionRequest, signal: AbortSignal, knowledge: KnowledgeMcpLease, askQuestion?: AskQuestion): Promise<void> {
  let child: ChildProcess | undefined;
  const options: Options = withClaudeKnowledge({
    spawnClaudeCodeProcess: (options) => {
      const command = withParentDeathSignal(options.command, options.args);
      const process = spawn(command.command, command.args, {
        cwd: options.cwd, env: options.env, signal: options.signal,
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      child = process;
      return process;
    },
    cwd: run.projectDirectory,
    resume: run.providerSessionId,
    model: run.model ?? DEFAULT_CODING_MODELS['claude-code'],
    effort: run.effort as Options['effort'],
    permissionMode: 'auto',
    settingSources: run.access === 'workspace-write' ? ['user', 'project', 'local'] : [],
    tools: run.access === 'workspace-write' ? undefined : ['Read', 'Glob', 'Grep'],
    canUseTool: async (name, input) => {
      if (signal.aborted) return { behavior: 'deny', message: 'Task stopped.' };
      if (name.startsWith(`mcp__${KNOWLEDGE_MCP_NAME}__`)) return { behavior: 'allow', updatedInput: input };
      if (run.access !== 'workspace-write') {
        return ['Read', 'Glob', 'Grep'].includes(name)
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'This is a read-only task.' };
      }
      return await permission(name, input)
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: 'The user declined this operation.' };
    },
    // Opt into the AskUserQuestion dialog so the CLI hands us the real
    // questions/options instead of routing the tool through canUseTool (which
    // could only show an allow/deny prompt). Declaring the kind is required —
    // the CLI fails closed and emits nothing otherwise.
    ...(askQuestion
      ? {
          supportedDialogKinds: [ASK_USER_QUESTION_DIALOG],
          onUserDialog: (request: UserDialogRequest) => askUserQuestionDialog(request, askQuestion),
        }
      : {}),
    abortController: new AbortController(),
  }, knowledge);
  const abort = () => options.abortController!.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  let complete = false;
  const stream = query({ prompt: run.prompt, options });
  try {
    for await (const message of stream) {
      if ('session_id' in message) emit({ type: 'provider_session', data: { id: message.session_id } });
      if (message.type === 'assistant') {
        for (const block of message.message.content) {
          if (block.type === 'text') emit({ type: 'message_assistant', data: { content: block.text } });
          if (block.type === 'tool_use') emit({ type: 'tool_call', data: { id: block.id, name: block.name, arguments: block.input } });
        }
      }
      if (message.type === 'user' && Array.isArray(message.message.content)) {
        for (const block of message.message.content) {
          if (block.type === 'tool_result') emit({ type: 'tool_result', data: {
            id: block.tool_use_id, ...(block.is_error ? { error: block.content } : { result: block.content }),
          } });
        }
      }
      if (message.type === 'result') {
        if (message.subtype !== 'success' || message.is_error) {
          throw new Error('errors' in message ? message.errors.join('; ') : 'Claude Code reported an unsuccessful result.');
        }
        complete = true;
        emit({ type: 'coding_result', data: { text: message.result, costUsd: message.total_cost_usd, turns: message.num_turns } });
      }
    }
    if (!complete && !signal.aborted) throw new Error('Claude Code exited without a result.');
  } finally {
    signal.removeEventListener('abort', abort);
    stream.close();
    await reapChild(child);
  }
}

async function runCodex(run: CodingRun, emit: CodingEmitter, signal: AbortSignal, knowledge: KnowledgeMcpLease): Promise<void> {
  if (signal.aborted) return;
  const command = withParentDeathSignal(process.env.SYNDATIS_CODEX_BIN || 'codex', codexArgs(run, knowledge));
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command.command, command.args, {
      cwd: run.projectDirectory, stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', windowsHide: true,
      env: { ...process.env, [KNOWLEDGE_MCP_TOKEN_ENV]: knowledge.token },
    });
    let stderr = '';
    let buffer = '';
    let completed = false;
    let failure: Error | undefined;
    let closed = false;
    let killTimer: NodeJS.Timeout | undefined;
    const decoder = new StringDecoder('utf8');
    const kill = (sig: NodeJS.Signals) => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch { /* already exited */ }
    };
    const stop = () => {
      if (closed) return;
      kill('SIGTERM');
      if (!killTimer) killTimer = setTimeout(() => kill('SIGKILL'), 2000);
    };
    const fail = (error: Error) => { failure ??= error; stop(); };
    const line = (value: string) => {
      if (!value.trim()) return;
      if (value.length > 2_000_000) { fail(new Error('Codex event exceeded the 2 MB limit.')); return; }
      try {
        const event = JSON.parse(value);
        if (event.type === 'thread.started') emit({ type: 'provider_session', data: { id: event.thread_id } });
        if (event.type === 'turn.completed') completed = true;
        if (event.type === 'turn.failed') failure = new Error(event.error?.message ?? 'Codex turn failed.');
        if (event.type === 'error') emit({ type: 'progress', data: { message: event.message ?? 'Codex reported an error.' } });
        const item = event.item;
        if (!item) return;
        if (item.type === 'agent_message' && event.type === 'item.completed') {
          emit({ type: 'message_assistant', data: { content: item.text ?? '' } });
        } else if (!['agent_message', 'reasoning'].includes(item.type)) {
          if (event.type === 'item.started') emit({ type: 'tool_call', data: { id: item.id, name: item.type, arguments: item.command ?? item } });
          if (event.type === 'item.completed') emit({ type: 'tool_result', data: {
            id: item.id, name: item.type,
            ...(item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0)
              ? { error: item.aggregated_output ?? item } : { result: item.aggregated_output ?? item }),
          } });
        }
      } catch (error) { fail(new Error(`Invalid Codex event: ${error instanceof Error ? error.message : String(error)}`)); }
    };
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      let end: number;
      while ((end = buffer.indexOf('\n')) !== -1) {
        line(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
      if (buffer.length > 2_000_000) fail(new Error('Codex event exceeded the 2 MB limit.'));
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8000); });
    child.stdin.on('error', (error) => { if (!signal.aborted) fail(error); });
    child.on('error', (error) => { failure = error; });
    child.on('close', (code) => {
      closed = true;
      signal.removeEventListener('abort', stop);
      if (killTimer) clearTimeout(killTimer);
      line(buffer + decoder.end());
      if (signal.aborted) resolve();
      else if (failure) reject(failure);
      else if (code !== 0 || !completed) reject(new Error(`Codex exited ${code ?? 'by signal'}${!completed ? ' without completing the turn' : ''}. ${stderr}`));
      else resolve();
    });
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    child.stdin.end(`${knowledge.instructions}\n\n---\n\nUser assignment:\n${run.prompt}`);
  });
}
