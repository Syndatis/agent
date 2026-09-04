/**
 * The caller's model, standing in for the human at a workflow's HITL.
 *
 * When a workflow runs with no human present (delegated to a subagent, or a
 * nested workflow), its HumanInTheLoop states still need answering. The
 * calling agent cannot answer directly — its turn is blocked awaiting the
 * workflow tool's result — so a SEPARATE one-shot inference on the caller's
 * connection answers on its behalf, seeded with the session transcript, the
 * workflow's latest output, and the delegated task.
 *
 * This module holds the pure pieces (prompt construction + answer parsing) so
 * they can be tested without a model; {@link ../agents/persona-subagent}
 * supplies the executor that runs the inference.
 */
import type { AnswerAsHuman, HumanAnswer, HumanAnswerRequest } from './workflow-spawn.js';

export const ANSWERER_SYSTEM_PROMPT = `You are standing in for the user who delegated a task to an automated, multi-step workflow. The user is waiting on the workflow's result and cannot be reached, so you answer its questions on their behalf, exactly as they would.

You are given: the conversation that led to the delegation, the task that was delegated, the workflow's most recent output, and the question the workflow is now asking (with the answers it will accept).

Two things to decide:
1. Is the delegated task now COMPLETE — has the workflow produced what was asked for, with nothing further you would tell it to do? If so, end it.
2. If not, which answer moves it toward completing the delegated task? Answer as the user would, using the delegated task and the workflow's output — do not invent new goals the user did not ask for.

Respond with a SINGLE JSON object and nothing else:
- To end the run because the task is done: {"done": true}
- To answer: {"option": "<the option name>", "params": { "<param>": "<value>", ... }}
Include every required parameter of the option you choose.`;

/** Build the per-question user prompt for the answerer. */
export function buildAnswererUserPrompt(req: HumanAnswerRequest): string {
  const parts: string[] = [];
  parts.push(`## The task that was delegated\n${req.delegatedTask?.trim() || '(none stated explicitly)'}`);
  parts.push(`## The conversation that led here\n${req.transcript.trim() || '(no prior conversation)'}`);
  parts.push(
    `## The workflow's most recent output\n${
      req.workflowOutput.trim() || '(nothing yet — this is its first question)'
    }`,
  );
  parts.push(`## The workflow is now asking\n${req.prompt.trim()}`);

  const optionLines = req.options.map((o) => {
    const params = (o.requiredParams ?? [])
      .map((p) => `${p.name} (${p.type}${p.required === false ? ', optional' : ''}): ${p.label}`)
      .join('; ');
    return `- "${o.name}" — ${o.label}${o.description ? ` — ${o.description}` : ''}${
      params ? `\n    parameters: ${params}` : ''
    }`;
  });
  parts.push(`## Answers it will accept\n${optionLines.join('\n') || '(no options offered)'}`);

  parts.push(
    'Reply with the JSON object only. If the delegated task is already complete, reply {"done": true}.',
  );
  return parts.join('\n\n');
}

/**
 * Parse the answerer's reply into a structured answer. Tolerant: pulls the
 * JSON object out of any surrounding prose or code fence, and — when the model
 * ignores the format but there is exactly one option taking a single text
 * param — falls back to using the raw reply as that param, so a plain-text
 * answer to a plain-text question still works.
 */
export function parseHumanAnswer(
  text: string,
  options: HumanAnswerRequest['options'],
): HumanAnswer {
  const obj = extractJsonObject(text);
  if (obj) {
    if (obj.done === true) return { done: true };
    const option = typeof obj.option === 'string' ? obj.option : undefined;
    const params =
      obj.params && typeof obj.params === 'object' ? (obj.params as Record<string, unknown>) : undefined;
    if (option || params) return { option, params };
  }

  // No usable JSON. If the question is a single-option, single-text-param form
  // (the common `awaitQuery` shape), treat the whole reply as that answer.
  const only = options.length === 1 ? options[0] : undefined;
  const textParam = only?.requiredParams?.find((p) => p.type === 'text' || p.type === 'string');
  const trimmed = text.trim();
  if (only && textParam && trimmed) {
    return { option: only.name, params: { [textParam.name]: trimmed } };
  }
  // Nothing parseable and no safe default: let the handler fall back to the
  // first option so the workflow still advances.
  return {};
}

/** Find and parse the first balanced `{…}` JSON object in `text`. */
function extractJsonObject(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf('{');
  if (start === -1) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1)) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/**
 * Build an {@link AnswerAsHuman} from a one-shot inference function. `infer`
 * runs a single completion on the caller's model given a system + user prompt
 * and returns its text.
 */
export function makeExecutorAnswerer(
  infer: (systemPrompt: string, userPrompt: string) => Promise<string>,
): AnswerAsHuman {
  return async (req) => {
    let text: string;
    try {
      text = await infer(ANSWERER_SYSTEM_PROMPT, buildAnswererUserPrompt(req));
    } catch {
      // If the stand-in inference fails, don't wedge the workflow: end the run
      // rather than loop on an unanswerable prompt.
      return { done: true };
    }
    return parseHumanAnswer(text, req.options);
  };
}
