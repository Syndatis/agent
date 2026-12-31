/**
 * Configuration form UI — connections, personas and MCP servers.
 *
 * Built from a small declarative field spec rather than hand-written markup
 * so the three forms share validation, dirty-tracking and the save/cancel
 * footer. The host does all the I/O; this file only ever posts messages.
 */
import { isStoredKeyPlaceholder, OPENAI_COMPATIBLE_PRESETS } from '@syndatis-agent/api-client';

import { escapeHtml } from '../markdown';
import { getVsCodeApi } from '../vscode-api';

import type { Field } from './fields';
import { mcpServerFields, savedMcpValues, type SavedMcpValues } from './mcp-fields';
import { formPayload, type FormKind } from './payload';

const vscode = getVsCodeApi();

interface WorkflowParamOption {
  name: string;
  type: string;
  label?: string;
  defaultValue?: unknown;
  enum?: (string | number)[];
  description?: string;
  placeholder?: string;
}

interface FormContext {
  providers: string[];
  modelListingProviders: string[];
  connections: Array<{ id: string; name: string; provider: string; model?: string }>;
  mcpServers: string[];
  nativePlugins: string[];
  workflows: Array<{ id: string; params: WorkflowParamOption[] }>;
}

/** One pinned workflow on a persona, as stored on `PersonaConfig.workflows`. */
interface PinnedWorkflow {
  workflowId: string;
  pinnedParams?: Record<string, unknown>;
}

type Value = Record<string, unknown>;

let kind: FormKind = 'connection';
let mode: 'create' | 'edit' = 'create';
let value: Value = {};
let context: FormContext = {
  providers: [],
  modelListingProviders: [],
  connections: [],
  mcpServers: [],
  nativePlugins: [],
  workflows: [],
};
let errors: Record<string, string> = {};
let modelOptions: string[] | undefined;
/**
 * The placeholder a connection read gives out for its saved key. It is never
 * shown as the key: the field starts empty, and empty means "keep it".
 */
let savedKey: string | undefined;
/** The placeholders an MCP server read gave out for its saved env and header values. */
let savedValues: SavedMcpValues = { env: {}, headers: {} };
/** What `check` found wrong with a field's text as typed, by field. */
let typedProblems: Record<string, string> = {};

const root = document.getElementById('root')!;

window.addEventListener('message', (event: MessageEvent) => {
  const msg = event.data as { type: string; [k: string]: unknown };
  switch (msg.type) {
    case 'init':
      kind = msg.kind as FormKind;
      mode = msg.mode as 'create' | 'edit';
      value = { ...(msg.value as Value) };
      savedKey = isStoredKeyPlaceholder(value.apiKey) ? value.apiKey : undefined;
      savedValues = savedMcpValues(value);
      typedProblems = {};
      context = msg.context as FormContext;
      render();
      return;
    case 'models':
      if (msg.error) {
        setTestResult('fail', `Could not list models: ${String(msg.error)}`);
        modelOptions = undefined;
      } else {
        modelOptions = msg.models as string[];
        setTestResult(undefined, '');
      }
      render();
      return;
    case 'testResult': {
      const modalities = msg.modalities as { image?: boolean; audio?: boolean } | undefined;
      const suffix = modalities
        ? ` Input modalities — image: ${modalityWord(modalities.image)}, audio: ${modalityWord(modalities.audio)}.`
        : '';
      setTestResult(msg.ok ? 'ok' : 'fail', String(msg.message ?? '') + suffix);
      return;
    }
    case 'saveFailed':
      setBusy(false);
      setTestResult('fail', String(msg.message ?? ''));
      return;
  }
});

// ---- field specs ----

/** Providers that speak OpenAI's APIs, and so can use either Chat Completions or Responses. */
const OPENAI_FAMILY = ['openai', 'openai-compatible'];
const WIRE_API_LABELS: Record<string, string> = { chat: 'Chat Completions', responses: 'Responses' };


function fieldsFor(k: FormKind): Field[] {
  switch (k) {
    case 'connection':
      return [
        {
          key: 'id',
          label: 'Id',
          type: 'text',
          required: true,
          lockedInEdit: true,
          hint: 'Stable identifier referenced by personas and workflows.',
        },
        { key: 'name', label: 'Name', type: 'text', required: true },
        {
          key: 'provider',
          label: 'Provider',
          type: 'select',
          required: true,
          options: context.providers,
        },
        {
          key: 'baseUrl',
          label: 'Base URL',
          type: 'text',
          placeholder: 'http://127.0.0.1:8080/v1',
          ...(value.provider === 'openai-compatible'
            ? {
                suggestions: OPENAI_COMPATIBLE_PRESETS.map((p) => ({ value: p.baseUrl, label: p.label })),
                hint: 'Pick LM Studio, Ollama, OpenRouter or Chutes from the list, or type the base URL of any server that speaks the OpenAI API.',
              }
            : { hint: 'Leave empty to use the provider default.' }),
        },
        { key: 'apiKey', label: 'API key', type: 'password' },
        { key: 'model', label: 'Model', type: 'model' },
        ...(OPENAI_FAMILY.includes(String(value.provider ?? ''))
          ? [{
              key: 'wireApi',
              label: 'API',
              type: 'select' as const,
              options: ['chat', 'responses'],
              hint: 'Empty means Chat Completions. Responses keeps a reasoning model’s reasoning across tool calls; some OpenAI models are served there only.',
            }]
          : []),
        {
          key: 'contextWindow',
          label: 'Context window',
          type: 'number',
          hint: 'Overrides the built-in lookup — set this for local servers.',
        },
        {
          key: 'maxCompletionTokens',
          label: 'Max completion tokens',
          type: 'number',
          hint: 'Leave empty for the provider default.',
        },
        {
          key: 'maxParallel',
          label: 'Max parallel',
          type: 'number',
          hint: 'Workflows that may run at once (more wait their turn), and the batch width of parallel Foreach loops. Unset or 1 = one at a time.',
        },
        { key: 'timeout', label: 'Timeout (ms)', type: 'number' },
        {
          key: 'stallTimeout',
          label: 'Stall timeout (ms)',
          type: 'number',
          hint: 'How long a streaming answer may send nothing before the request is aborted and retried. Empty derives it from the timeout; the first token gets 5× this locally, 2× hosted.',
        },
        {
          key: 'fallbackConnectionId',
          label: 'Fallback connection',
          type: 'select',
          options: context.connections.filter((c) => c.id !== value.id && context.providers.includes(c.provider)).map((c) => c.id),
          hint: 'Answers when this connection fails or is deactivated. This one is tested in the background and takes over again once it answers.',
        },
        // Read-only: the probed input modalities stored on the connection.
        // The text is computed at render time from `value.modalities`.
        { key: '__modalities', label: 'Input modalities', type: 'info' },
      ];

    case 'persona':
      return [
        { key: 'id', label: 'Id', type: 'text', required: true, lockedInEdit: true },
        { key: 'name', label: 'Name', type: 'text', required: true },
        { key: 'description', label: 'Description', type: 'text' },
        {
          key: 'connectionId',
          label: 'Connection',
          type: 'select',
          required: true,
          options: context.connections.map((c) => c.id),
        },
        {
          key: 'systemPrompt',
          label: 'System prompt',
          type: 'textarea',
          rows: 10,
          hint: 'Leave empty to use the persona’s prompt file, if it has one.',
        },
        {
          key: 'mcpServers',
          label: 'MCP servers',
          type: 'checkboxes',
          options: context.mcpServers,
        },
        {
          key: 'nativePlugins',
          label: 'Native plugins',
          type: 'checkboxes',
          options: context.nativePlugins,
        },
        {
          key: 'workflows',
          label: 'Workflows',
          type: 'workflows',
          hint: 'Subworkflows this persona can run. Check one to pin its default parameters.',
        },
      ];

    case 'mcpServer':
      return mcpServerFields(value.type, savedValues);
  }
}

// ---- rendering ----

function render(): void {
  const fields = fieldsFor(kind);
  const canTest = kind === 'connection' || kind === 'mcpServer';

  root.innerHTML = `
    <h1 class="form-title">${escapeHtml(titleFor())}</h1>
    <p class="form-subtitle">${escapeHtml(subtitleFor())}</p>
    <div id="testResult" class="test-result" hidden></div>
    <form id="form" autocomplete="off">
      ${fields.map(fieldHtml).join('')}
      <div class="form-actions">
        ${canTest ? `<button type="button" id="test" class="icon-button">Test</button>` : ''}
        <span class="spacer"></span>
        <button type="button" id="cancel" class="icon-button">Cancel</button>
        <button type="submit" id="save">Save</button>
      </div>
    </form>
  `;

  bind(fields);
}

/** yes / no / not probed, for the read-only modalities row. */
function modalityWord(value: boolean | undefined): string {
  return value === true ? 'yes' : value === false ? 'no' : 'not probed';
}

function fieldHtml(field: Field): string {
  const locked = field.lockedInEdit && mode === 'edit';
  const invalid = errors[field.key] ? ' invalid' : '';
  const raw = value[field.key];
  const id = `f-${field.key}`;

  let control: string;
  switch (field.type) {
    case 'info': {
      // Read-only informational row. The connection form uses it to show the
      // probed input modalities stored on the connection being edited.
      const modalities = (value as { modalities?: { image?: boolean; audio?: boolean; probedAt?: string } }).modalities;
      const text =
        field.key === '__modalities'
          ? modalities
            ? `image: ${modalityWord(modalities.image)}, audio: ${modalityWord(modalities.audio)}` +
              (modalities.probedAt ? ` (probed ${new Date(modalities.probedAt).toLocaleString()})` : '')
            : 'not probed yet — test the connection, or save it, to establish them.'
          : (field.hint ?? '');
      control = `<div class="hint" id="${id}">${escapeHtml(text)}</div>`;
      break;
    }
    case 'select': {
      const options = field.options ?? [];
      const current = raw != null ? String(raw) : '';
      // A value the server holds but this catalogue doesn't know about must
      // still survive an edit-and-save round trip.
      const all = current && !options.includes(current) ? [current, ...options] : options;
      control = `<select id="${id}"${locked ? ' disabled' : ''}>
        ${!field.required ? `<option value=""></option>` : ''}
        ${all
          .map(
            (o) =>
              `<option value="${escapeHtml(o)}"${o === current ? ' selected' : ''}>${escapeHtml(
                describeOption(field.key, o),
              )}</option>`,
          )
          .join('')}
      </select>`;
      break;
    }

    case 'checkboxes': {
      const selected = new Set(Array.isArray(raw) ? (raw as string[]) : []);
      const options = field.options ?? [];
      control = options.length
        ? `<div class="checkbox-list" id="${id}">
            ${options
              .map(
                (o) =>
                  `<label><input type="checkbox" value="${escapeHtml(o)}"${
                    selected.has(o) ? ' checked' : ''
                  } /> ${escapeHtml(o)}</label>`,
              )
              .join('')}
          </div>`
        : `<div class="hint">None available.</div>`;
      break;
    }

    case 'workflows': {
      const pinned = new Map<string, Record<string, unknown>>();
      if (Array.isArray(raw)) {
        for (const w of raw as PinnedWorkflow[]) {
          if (w && w.workflowId) pinned.set(w.workflowId, w.pinnedParams ?? {});
        }
      }
      const wfs = context.workflows ?? [];
      control = wfs.length
        ? `<div class="workflow-list" id="${id}">
            ${wfs
              .map((wf) => {
                const on = pinned.has(wf.id);
                const params =
                  on && wf.params.length
                    ? `<div class="workflow-params">${wf.params
                        .map((p) =>
                          workflowParamControl(wf.id, p, (pinned.get(wf.id) ?? {})[p.name]),
                        )
                        .join('')}</div>`
                    : '';
                return `<div class="workflow-item" data-wf="${escapeHtml(wf.id)}">
                  <label class="workflow-head"><input type="checkbox" class="wf-toggle" value="${escapeHtml(
                    wf.id,
                  )}"${on ? ' checked' : ''} /> ${escapeHtml(wf.id)}</label>
                  ${params}
                </div>`;
              })
              .join('')}
          </div>`
        : `<div class="hint">None available.</div>`;
      break;
    }

    case 'textarea':
    case 'lines': {
      const text = field.format ? field.format(raw) : raw != null ? String(raw) : '';
      control = `<textarea id="${id}" rows="${field.rows ?? 4}">${escapeHtml(text)}</textarea>`;
      break;
    }

    case 'model': {
      const current = raw != null ? String(raw) : '';
      const listable = context.modelListingProviders.includes(String(value.provider ?? ''));
      const picker =
        modelOptions && modelOptions.length
          ? `<select id="${id}-select">
              <option value="">— pick a model —</option>
              ${modelOptions
                .map(
                  (m) =>
                    `<option value="${escapeHtml(m)}"${
                      m === current ? ' selected' : ''
                    }>${escapeHtml(m)}</option>`,
                )
                .join('')}
            </select>`
          : '';
      control = `<div class="with-button">
          <input id="${id}" type="text" value="${escapeHtml(current)}" placeholder="model name" />
          ${listable ? `<button type="button" id="${id}-fetch" class="icon-button">Fetch</button>` : ''}
        </div>
        ${picker}`;
      break;
    }

    case 'number':
      control = `<input id="${id}" type="number" value="${
        raw != null ? escapeHtml(String(raw)) : ''
      }"${locked ? ' readonly' : ''} />`;
      break;

    case 'password': {
      // The saved key's placeholder is not a key: typing into it would append to it.
      const kept = isStoredKeyPlaceholder(raw);
      control = `<input id="${id}" type="password" value="${
        raw != null && !kept ? escapeHtml(String(raw)) : ''
      }"${kept ? ' placeholder="Saved key kept. Type a new key to replace it."' : ''} />`;
      break;
    }

    default:
      control = `<input id="${id}" type="text" value="${
        raw != null ? escapeHtml(String(raw)) : ''
      }"${locked ? ' readonly' : ''}${
        field.placeholder ? ` placeholder="${escapeHtml(field.placeholder)}"` : ''
      }${field.suggestions ? ` list="${id}-suggestions"` : ''} />${
        field.suggestions
          ? `<datalist id="${id}-suggestions">${field.suggestions
              .map((s) => `<option value="${escapeHtml(s.value)}" label="${escapeHtml(s.label)}"></option>`)
              .join('')}</datalist>`
          : ''
      }`;
  }

  return `
    <div class="field${invalid}" data-field="${field.key}">
      <label for="${id}">${escapeHtml(field.label)}${field.required ? ' *' : ''}</label>
      ${control}
      ${field.hint ? `<span class="hint">${escapeHtml(field.hint)}</span>` : ''}
      ${errors[field.key] ? `<span class="field-error">${escapeHtml(errors[field.key])}</span>` : ''}
    </div>`;
}

function describeOption(key: string, option: string): string {
  if (key === 'wireApi') return WIRE_API_LABELS[option] ?? option;
  // The servers it covers are named, so a user looking for Ollama finds it.
  if (key === 'provider' && option === 'openai-compatible') return `${option} (${OPENAI_COMPATIBLE_PRESETS.map((p) => p.label).join(', ')}, …)`;
  if (key !== 'connectionId' && key !== 'fallbackConnectionId') return option;
  const conn = context.connections.find((c) => c.id === option);
  if (!conn) return option;
  return `${conn.name} (${[conn.provider, conn.model].filter(Boolean).join(' · ')})`;
}

/** One input for a pinned workflow parameter, typed by its declared kind. */
function workflowParamControl(wfId: string, p: WorkflowParamOption, current: unknown): string {
  const cur = current !== undefined ? current : p.defaultValue;
  const inputId = `wfp-${wfId}-${p.name}`;
  const attrs = `class="wf-param" data-wf="${escapeHtml(wfId)}" data-param="${escapeHtml(
    p.name,
  )}" data-ptype="${escapeHtml(p.type)}" id="${inputId}"`;

  let ctrl: string;
  if (p.type === 'boolean') {
    ctrl = `<input type="checkbox" ${attrs}${cur ? ' checked' : ''} />`;
  } else if (p.enum && p.enum.length) {
    ctrl = `<select ${attrs}><option value=""></option>${p.enum
      .map(
        (e) =>
          `<option value="${escapeHtml(String(e))}"${
            String(e) === String(cur ?? '') ? ' selected' : ''
          }>${escapeHtml(String(e))}</option>`,
      )
      .join('')}</select>`;
  } else if (p.type === 'connection') {
    // Reuse the connection catalogue so pinned connections are picked, not typed.
    const conns = context.connections.map((c) => c.id);
    const val = cur != null ? String(cur) : '';
    const all = val && !conns.includes(val) ? [val, ...conns] : conns;
    ctrl = `<select ${attrs}><option value="">(persona default)</option>${all
      .map(
        (o) =>
          `<option value="${escapeHtml(o)}"${o === val ? ' selected' : ''}>${escapeHtml(
            describeOption('connectionId', o),
          )}</option>`,
      )
      .join('')}</select>`;
  } else {
    const type = p.type === 'number' ? 'number' : 'text';
    ctrl = `<input type="${type}" ${attrs} value="${cur != null ? escapeHtml(String(cur)) : ''}"${
      p.placeholder ? ` placeholder="${escapeHtml(p.placeholder)}"` : ''
    } />`;
  }

  return `<div class="workflow-param">
    <label for="${inputId}">${escapeHtml(p.label ?? p.name)}</label>
    ${ctrl}
    ${p.description ? `<span class="hint">${escapeHtml(p.description)}</span>` : ''}
  </div>`;
}

/** Read the pinned-workflow control tree back into `PersonaConfig.workflows`. */
function collectWorkflows(): PinnedWorkflow[] {
  const list = document.getElementById('f-workflows');
  if (!list) {
    return Array.isArray(value.workflows) ? (value.workflows as PinnedWorkflow[]) : [];
  }
  const out: PinnedWorkflow[] = [];
  for (const item of list.querySelectorAll<HTMLElement>('.workflow-item')) {
    const toggle = item.querySelector<HTMLInputElement>('.wf-toggle');
    if (!toggle || !toggle.checked) continue;
    const pinnedParams: Record<string, unknown> = {};
    for (const pe of item.querySelectorAll<HTMLInputElement | HTMLSelectElement>('.wf-param')) {
      const name = pe.getAttribute('data-param');
      const ptype = pe.getAttribute('data-ptype');
      if (!name) continue;
      if (ptype === 'boolean') {
        if ((pe as HTMLInputElement).checked) pinnedParams[name] = true;
        continue;
      }
      const v = pe.value.trim();
      if (v === '') continue; // empty ⇒ don't pin; the workflow uses its own default
      pinnedParams[name] = ptype === 'number' ? Number(v) : v;
    }
    out.push(
      Object.keys(pinnedParams).length
        ? { workflowId: toggle.value, pinnedParams }
        : { workflowId: toggle.value },
    );
  }
  return out;
}

// ---- wiring ----

function bind(fields: Field[]): void {
  for (const field of fields) {
    const id = `f-${field.key}`;
    const el = document.getElementById(id);

    if (field.type === 'checkboxes') {
      el?.addEventListener('change', () => {
        const boxes = el.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
        value[field.key] = [...boxes].filter((b) => b.checked).map((b) => b.value);
      });
      continue;
    }

    if (field.type === 'workflows') {
      el?.addEventListener('change', (e) => {
        value[field.key] = collectWorkflows();
        // Toggling a workflow shows/hides its parameter block, so re-render;
        // param edits (input/select change) just update the collected value.
        if ((e.target as HTMLElement).classList.contains('wf-toggle')) render();
      });
      el?.addEventListener('input', () => {
        value[field.key] = collectWorkflows();
      });
      continue;
    }

    if (field.type === 'model') {
      const input = el as HTMLInputElement | null;
      input?.addEventListener('input', () => {
        value.model = input.value;
      });
      document.getElementById(`${id}-fetch`)?.addEventListener('click', () => {
        setTestResult('busy', 'Listing models…');
        // A saved connection whose key was not retyped is named by its id: the
        // server lists models with the key it holds.
        const keptKey = !value.apiKey || isStoredKeyPlaceholder(value.apiKey);
        vscode.postMessage({
          type: 'fetchModels',
          provider: String(value.provider ?? ''),
          baseUrl: value.baseUrl ? String(value.baseUrl) : undefined,
          apiKey: keptKey ? undefined : String(value.apiKey),
          connectionId: mode === 'edit' && keptKey && value.id ? String(value.id) : undefined,
        });
      });
      const select = document.getElementById(`${id}-select`) as HTMLSelectElement | null;
      select?.addEventListener('change', () => {
        if (!select.value) return;
        value.model = select.value;
        if (input) input.value = select.value;
      });
      continue;
    }

    el?.addEventListener('input', () => {
      const control = el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
      value[field.key] = readControl(field, control.value);
      // An emptied key field keeps the saved key.
      if (field.type === 'password' && control.value === '' && savedKey) value[field.key] = savedKey;
      noteTypedProblem(field, control.value);
      if (errors[field.key]) {
        delete errors[field.key];
        document.querySelector(`.field[data-field="${field.key}"]`)?.classList.remove('invalid');
      }
    });
    el?.addEventListener('change', () => {
      const control = el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
      value[field.key] = readControl(field, control.value);
      if (field.type === 'password' && control.value === '' && savedKey) value[field.key] = savedKey;
      // The model picker's availability depends on the chosen provider.
      if (field.key === 'provider') {
        modelOptions = undefined;
        render();
      }
      // A stdio server and a remote one have different fields.
      if (kind === 'mcpServer' && field.key === 'type') render();
    });
  }

  document.getElementById('cancel')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'cancel' });
  });

  document.getElementById('test')?.addEventListener('click', () => {
    setTestResult('busy', 'Testing…');
    vscode.postMessage({ type: 'test', value: formPayload(kind, 'create', value, fieldsFor(kind)) });
  });

  document.getElementById('form')?.addEventListener('submit', (e: Event) => {
    e.preventDefault();
    if (!validate()) {
      render();
      return;
    }
    setBusy(true);
    vscode.postMessage({ type: 'save', value: formPayload(kind, mode, value, fieldsFor(kind)) });
  });
}

function readControl(field: Field, raw: string): unknown {
  if (field.parse) return field.parse(raw);
  if (field.type === 'number') return raw.trim() === '' ? undefined : Number(raw);
  return raw;
}

function noteTypedProblem(field: Field, raw: string): void {
  if (!field.check) return;
  const problem = field.check(raw);
  if (problem) typedProblems[field.key] = problem;
  else delete typedProblems[field.key];
}

function validate(): boolean {
  errors = {};
  for (const field of fieldsFor(kind)) {
    if (typedProblems[field.key]) errors[field.key] = typedProblems[field.key];
    if (!field.required) continue;
    const v = value[field.key];
    if (v == null || (typeof v === 'string' && v.trim() === '')) {
      errors[field.key] = `${field.label} is required.`;
    }
  }
  if (kind === 'connection' || kind === 'persona') {
    // Core's rule for connection and persona ids (`isConfigId`): they name the registry file.
    const id = String(value.id ?? '');
    if (id && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) {
      errors.id = 'Start with a letter or digit; use letters, digits, dash or underscore only.';
    }
  }
  return Object.keys(errors).length === 0;
}

function titleFor(): string {
  const noun = kind === 'mcpServer' ? 'MCP server' : kind === 'persona' ? 'persona' : 'connection';
  return mode === 'create' ? `New ${noun}` : `Edit ${noun}`;
}

function subtitleFor(): string {
  switch (kind) {
    case 'connection':
      return 'An LLM provider endpoint that personas, chats and workflows can reference.';
    case 'persona':
      return 'A named agent configuration: connection, system prompt and the tools it may load.';
    case 'mcpServer':
      return 'An MCP server whose tools become available to sessions that request it.';
  }
}

function setTestResult(kindOf: 'ok' | 'fail' | 'busy' | undefined, message: string): void {
  const el = document.getElementById('testResult');
  if (!el) return;
  if (!kindOf) {
    el.setAttribute('hidden', '');
    return;
  }
  el.className = `test-result ${kindOf}`;
  el.textContent = message;
  el.removeAttribute('hidden');
}

function setBusy(busy: boolean): void {
  const save = document.getElementById('save') as HTMLButtonElement | null;
  if (save) {
    save.disabled = busy;
    save.textContent = busy ? 'Saving…' : 'Save';
  }
}

vscode.postMessage({ type: 'ready' });
