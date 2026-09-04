/**
 * Workflow editor — TUI sibling of the GUI WorkflowEditor.
 *
 * Same behaviour: chat with an LLM that has the structured edit + view
 * tools, auto-validate dangling states at end-of-turn, save to the
 * registry. Differences from the GUI: no live graph rendering. Use
 * `/dot` to dump a GraphViz rendition on demand, `/outline` for a quick
 * text summary, `/state <name>` for one state's full JSON.
 *
 * REPL slash commands:
 *   /help                            list commands
 *   /outline                         compact name+type+edges JSON
 *   /dot                             GraphViz DOT — pipe to `dot -Tsvg`
 *   /state <name>                    full StateConfig JSON
 *   /transition <state> <name>       single edge JSON
 *   /validate                        current validation issues + dangling list
 *   /save [id]                       persist to ~/.synagent/workflows/
 *   /quit                            exit (prompts to save when dirty)
 */

import * as readline from 'readline';

import type { LLMExecutor, Tool } from '@syndatis-agent/core/classes/LLMExecutor';
import {
  EDIT_FUNCTIONS,
  TOOL_DESCRIPTORS,
  VIEW_FUNCTIONS,
  VIEW_TOOL_DESCRIPTORS,
  WorkflowService,
  buildGraphDot,
  buildGraphOutline,
  buildReachabilityNote,
  buildWorkflowEditorSystemPrompt,
  emptyWorkflow,
  findDanglingStates,
  formatAbilityCatalogue,
  formatHarnessCatalogue,
  normalizeStateGraphConfig,
  type EditResult,
} from '@syndatis-agent/core/services';
import type { StateGraphConfig } from '@syndatis-agent/core/types';
import { getHarnessCatalogue, registerHarnessProvider } from '@syndatis-agent/harness';
import chalk from 'chalk';
import { Command } from 'commander';
import inquirer from 'inquirer';

import { selectExecutor } from '../lib/connection-picker.js';
import {
  setReasoningVisibility,
  StreamingRenderer,
  shouldShowReasoning,
} from '../lib/streaming-renderer.js';

const MAX_AUTO_VALIDATION_ROUNDS = 3;

interface EditorState {
  draft: StateGraphConfig;
  baseId?: string;
  dirty: boolean;
}

export function createEditWorkflowCommand(): Command {
  return new Command('edit')
    .description(
      'Edit a workflow via LLM chat (TUI). Loads from the registry by id, or starts a fresh draft. Same behaviour as the desktop editor; use /dot for a static GraphViz rendering.',
    )
    .argument('[workflow]', 'Workflow registry id to edit. Omit to start a new draft.')
    .option('-c, --connection-id <id>', 'Connection ID (default: prompt)')
    .option('--name <name>', 'Name for a new draft (only when no workflow argument is given)')
    .option('--hide-reasoning', 'Suppress reasoning content; the thinking indicator still shows.')
    .action(
      async (
        workflow: string | undefined,
        opts: { connectionId?: string; name?: string; hideReasoning?: boolean },
      ) => {
      try {
        if (opts.hideReasoning) {
          process.env.SYNDATIS_HIDE_REASONING = '1';
        }
        registerHarnessProvider();
        const executor = await selectExecutor({ connectionId: opts.connectionId });
        const editor = await loadEditorState(workflow, opts.name);
        registerTools(executor, editor);
        executor.setAutoPerformTool(true);
        executor.setSystemPrompt(buildPrompt(editor.draft));

        printBanner(editor);
        await runRepl(executor, editor);
        process.exit(0);
      } catch (err) {
        console.error(chalk.red(`\n❌ ${err instanceof Error ? err.message : String(err)}\n`));
        process.exit(1);
      }
      },
    );
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function loadEditorState(workflow: string | undefined, name?: string): Promise<EditorState> {
  if (workflow) {
    const loaded = await WorkflowService.getWorkflow(workflow);
    if (!loaded) throw new Error(`Workflow '${workflow}' not found in the registry`);
    return { draft: normalizeStateGraphConfig(loaded), baseId: workflow, dirty: false };
  }
  const draftName = name?.trim() || (await promptDraftName());
  return {
    draft: normalizeStateGraphConfig(emptyWorkflow(draftName)),
    dirty: false,
  };
}

async function promptDraftName(): Promise<string> {
  const { draftName } = await inquirer.prompt({
    type: 'input',
    name: 'draftName',
    message: 'Name for the new workflow draft:',
    default: 'Untitled Workflow',
  });
  return String(draftName).trim() || 'Untitled Workflow';
}

// ---------------------------------------------------------------------------
// Tool wiring
// ---------------------------------------------------------------------------

function registerTools(executor: LLMExecutor, editor: EditorState): void {
  executor.clearTools();
  for (const descriptor of TOOL_DESCRIPTORS) {
    const fn = EDIT_FUNCTIONS[descriptor.name];
    if (!fn) continue;
    const tool: Tool = {
      name: descriptor.name,
      description: descriptor.description,
      parameters: descriptor.parameters,
      executor: async (args: Record<string, unknown>) => {
        const result: EditResult = fn(editor.draft, args);
        if (result.success) {
          editor.draft = result.config;
          editor.dirty = true;
          process.stdout.write(chalk.green(`  ✓ ${descriptor.name}: ${result.message ?? 'ok'}\n`));
          return JSON.stringify({
            ok: true,
            message: result.message,
            validation: result.validation,
          });
        }
        process.stdout.write(chalk.red(`  ✗ ${descriptor.name}: ${result.error}\n`));
        return JSON.stringify({ ok: false, error: result.error, validation: result.validation });
      },
    };
    executor.addTool(tool);
  }
  for (const descriptor of VIEW_TOOL_DESCRIPTORS) {
    const fn = VIEW_FUNCTIONS[descriptor.name];
    if (!fn) continue;
    executor.addTool({
      name: descriptor.name,
      description: descriptor.description,
      parameters: descriptor.parameters,
      executor: async (args: Record<string, unknown>) => fn(editor.draft, args ?? {}),
    });
  }
}

// ---------------------------------------------------------------------------
// System prompt (reuses the GUI editor's text, via the shared builder)
// ---------------------------------------------------------------------------

function buildPrompt(draft: StateGraphConfig): string {
  return buildWorkflowEditorSystemPrompt({
    draft,
    validation: WorkflowService.validate(draft),
    harnessCatalogue: formatHarnessCatalogue(getHarnessCatalogue()),
    abilityCatalogue: formatAbilityCatalogue(),
    reachabilityNote: buildReachabilityNote(draft, findDanglingStates(draft)),
  });
}

// ---------------------------------------------------------------------------
// REPL
// ---------------------------------------------------------------------------

function printBanner(editor: EditorState): void {
  console.log('');
  console.log(chalk.cyan('━━━ Workflow Editor (TUI) ━━━'));
  console.log(
    editor.baseId
      ? `  Editing: ${chalk.bold(editor.draft.name)} (id: ${editor.baseId})`
      : `  New draft: ${chalk.bold(editor.draft.name)}`,
  );
  console.log((`  States: ${editor.draft.states.length}, initial: '${editor.draft.initialState || '(unset)'}'`));
  console.log(('  Type a request, or use /help for slash commands.'));
  console.log('');
}

async function runRepl(executor: LLMExecutor, editor: EditorState): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (prompt: string) => new Promise<string>((res) => rl.question(prompt, res));
  try {
    while (true) {
      const raw = await ask(chalk.bold.cyan('editor> '));
      const input = raw.trim();
      if (!input) continue;
      if (input.startsWith('/')) {
        const action = await handleSlashCommand(input, executor, editor, ask);
        if (action === 'quit') return;
        continue;
      }
      await sendChatMessage(executor, editor, input);
    }
  } finally {
    rl.close();
  }
}

type SlashAction = 'continue' | 'quit';

async function handleSlashCommand(
  input: string,
  executor: LLMExecutor,
  editor: EditorState,
  ask: (q: string) => Promise<string>,
): Promise<SlashAction> {
  const [cmd, ...rest] = input.split(/\s+/);
  const arg = rest.join(' ').trim();
  switch (cmd) {
    case '/help':
      printHelp();
      return 'continue';
    case '/outline':
      console.log(JSON.stringify(buildGraphOutline(editor.draft), null, 2));
      return 'continue';
    case '/dot':
      console.log(buildGraphDot(editor.draft));
      return 'continue';
    case '/state': {
      if (!arg) {
        console.log(chalk.yellow('  Usage: /state <stateName>'));
        return 'continue';
      }
      console.log(VIEW_FUNCTIONS.view_state(editor.draft, { name: arg }));
      return 'continue';
    }
    case '/transition': {
      const [stateName, ...transitionParts] = rest;
      const transitionName = transitionParts.join(' ').trim();
      if (!stateName || !transitionName) {
        console.log(chalk.yellow('  Usage: /transition <state> <transitionName>'));
        return 'continue';
      }
      console.log(
        VIEW_FUNCTIONS.view_transition(editor.draft, {
          fromState: stateName,
          transitionName,
        }),
      );
      return 'continue';
    }
    case '/validate': {
      const validation = WorkflowService.validate(editor.draft);
      const dangling = findDanglingStates(editor.draft);
      console.log(
        validation.isValid
          ? chalk.green('  ✓ Schema validation: OK')
          : chalk.red(`  ✗ Schema validation:\n${validation.issues.map((i) => `    - ${i}`).join('\n')}`),
      );
      if (dangling.length > 0) {
        console.log(chalk.yellow(`  ⚠ Unreachable states: ${dangling.join(', ')}`));
      } else {
        console.log(chalk.green('  ✓ Reachability: all states reachable from initialState'));
      }
      return 'continue';
    }
    case '/save': {
      await saveDraft(editor, arg || undefined);
      return 'continue';
    }
    case '/reasoning': {
      const target = arg.trim().toLowerCase();
      let next: boolean;
      if (target === 'on' || target === 'show') next = true;
      else if (target === 'off' || target === 'hide') next = false;
      else next = !shouldShowReasoning();
      setReasoningVisibility(next);
      console.log(
        chalk.green(`  ✓ Reasoning ${next ? 'shown inline' : 'hidden (thinking indicator stays)'}`),
      );
      return 'continue';
    }
    case '/quit':
    case '/exit':
    case '/q': {
      if (editor.dirty) {
        const ans = (await ask(chalk.yellow('  Unsaved changes. Save before quit? [Y/n] ')))
          .trim()
          .toLowerCase();
        if (ans === '' || ans === 'y' || ans === 'yes') {
          await saveDraft(editor, undefined);
        }
      }
      console.log(('  Goodbye!'));
      return 'quit';
    }
    default:
      console.log(chalk.yellow(`  Unknown command: ${cmd}. Type /help.`));
      return 'continue';
  }
}

function printHelp(): void {
  console.log(chalk.cyan('Slash commands:'));
  console.log('  /help                          this list');
  console.log('  /outline                       compact graph outline (JSON)');
  console.log('  /dot                           GraphViz DOT rendition (pipe to `dot -Tsvg`)');
  console.log('  /state <name>                  full StateConfig JSON for one state');
  console.log('  /transition <state> <name>     single edge JSON');
  console.log('  /validate                      schema + reachability check');
  console.log('  /save [id]                     persist to ~/.synagent/workflows/');
  console.log('  /reasoning [on|off]            show / hide model reasoning (indicator stays)');
  console.log('  /quit | /exit | /q             exit (prompts to save when dirty)');
  console.log('');
  console.log(chalk.cyan('Anything else is sent to the LLM as a chat message.'));
}

async function saveDraft(editor: EditorState, idOverride?: string): Promise<void> {
  const validation = WorkflowService.validate(editor.draft);
  if (!validation.isValid) {
    console.log(chalk.red(`  ✗ Cannot save invalid workflow:\n${validation.issues.map((i) => `    - ${i}`).join('\n')}`));
    return;
  }
  const targetId = idOverride ?? editor.baseId ?? '';
  const finalId = await WorkflowService.saveWorkflow(targetId, editor.draft);
  const filePath = WorkflowService.getWorkflowFilePath(finalId);
  editor.baseId = finalId;
  editor.dirty = false;
  console.log(chalk.green(`  ✓ Saved as '${finalId}' at ${filePath}`));
}

// ---------------------------------------------------------------------------
// Chat turn
// ---------------------------------------------------------------------------

async function sendChatMessage(
  executor: LLMExecutor,
  editor: EditorState,
  content: string,
): Promise<void> {
  // Auto-validation loop mirrors the server's WorkflowEditorSession.sendMessage:
  // after each turn, check for dangling states; if any, ask the LLM to fix.
  let prompt = content;
  let lastDangling: string[] = [];
  for (let round = 0; round < MAX_AUTO_VALIDATION_ROUNDS; round++) {
    executor.setSystemPrompt(buildPrompt(editor.draft));
    process.stdout.write((round === 0 ? '\n[assistant]\n' : '\n[assistant — auto-correction]\n'));
    const renderer = new StreamingRenderer(executor, {
      showReasoning: shouldShowReasoning(),
    });
    const response = await renderer.run(prompt);
    // If nothing streamed (some providers send the whole response on done),
    // dump the final content so the user sees the assistant turn.
    if (!renderer.hasPrintedContent() && response.content) {
      process.stdout.write(response.content);
      process.stdout.write('\n');
    }

    const dangling = findDanglingStates(editor.draft);
    if (dangling.length === 0) break;
    const noProgress =
      lastDangling.length === dangling.length && lastDangling.every((n, i) => n === dangling[i]);
    lastDangling = dangling;
    const isFinal = round === MAX_AUTO_VALIDATION_ROUNDS - 1;
    if (isFinal || noProgress) {
      console.log(
        chalk.yellow(
          `  ⚠ Auto-validation: ${dangling.length} state(s) still unreachable (${dangling.join(', ')}). Stopping after ${round + 1} round(s).`,
        ),
      );
      break;
    }
    console.log(
      chalk.yellow(
        `  ⚠ Auto-validation: ${dangling.length} dangling state(s) (${dangling.join(', ')}); asking the model to fix.`,
      ),
    );
    prompt =
      `Auto-validation: after your last response the workflow has the following states unreachable from '${editor.draft.initialState}': ${dangling.join(', ')}. ` +
      `Either wire them up with appropriate transitions (use add_transition / update_state / view_graph_outline as needed) or remove them with delete_state if they were left over. ` +
      `If they are intentionally orphaned mid-edit, just say so explicitly and I will stop pinging you about it.`;
  }
}
