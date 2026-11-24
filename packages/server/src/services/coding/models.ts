import type { CodingProvider, ExecutorModelCatalog } from '@syndatis-agent/session-view';

import { getExecutorModels } from '../ExecutorModels.js';

import { DEFAULT_DELEGATE_EFFORTS } from './defaults.js';

export type ResolvedCodingModel =
  | { ok: true; model?: string; effort?: string; note?: string }
  | { ok: false; error: string };

/** `xHigh`, `x-high`, `XHIGH` → `xhigh`. */
function effortKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Turn what a model (or the user it quotes) called a coding model — an id,
 * a display name, or a short name like `astra` for `gpt-6.2-astra` — into the
 * CLI's own id, and check the effort against what that model supports.
 * Several matches take the first in the CLI's own order (its newest), and say
 * so. A name that matches nothing, or any name without a catalog (discovery
 * failed), is passed through as a custom id with a note, never refused: only
 * an effort the resolved model does not take is. That is for a model the user
 * chose (a connection, a chat). A caller relaying a model's own wording
 * (`run_coding_agent`) asks for `unknownModel: 'refuse'`: there a name that
 * matches nothing is far more often a wrong name than a custom id, and the
 * refusal names the choices.
 */
export async function resolveCodingModel(
  provider: CodingProvider,
  model: string | undefined,
  effort: string | undefined,
  catalogOf: (provider: CodingProvider) => Promise<ExecutorModelCatalog> = getExecutorModels,
  options: { unknownModel?: 'pass' | 'refuse' } = {},
): Promise<ResolvedCodingModel> {
  if (!model && !effort) return { ok: true };
  const catalog = await catalogOf(provider);
  const available = catalog.models;
  let id = model;
  let note: string | undefined;
  if (model && available.length) {
    const want = model.toLowerCase();
    const exact = available.find((m) => m.id.toLowerCase() === want || m.name?.toLowerCase() === want);
    const partial = exact ? [exact] : available.filter((m) =>
      [m.id, m.name ?? ''].some((label) => {
        const l = label.toLowerCase();
        return l.endsWith(`-${want}`) || l.split(/[\s\-_.]+/).includes(want);
      }));
    const loose = partial.length ? partial : available.filter((m) => m.id.toLowerCase().includes(want) || m.name?.toLowerCase().includes(want));
    if (!loose.length && options.unknownModel === 'refuse') {
      return { ok: false, error: `No ${provider} model matches '${model}'. Available: ${available.map((m) => m.id).join(', ')}.` };
    }
    if (!loose.length) {
      // An id the CLI's list leaves out is still an id the CLI may take: it
      // goes through as written, as it does when there is no list at all.
      note = `'${model}' is not in the ${provider} model list (${available.map((m) => m.id).join(', ')}); passing it to the CLI as a custom model id.`;
    } else {
      id = loose[0].id;
      if (loose.length > 1) note = `'${model}' matched ${loose.map((m) => m.id).join(', ')}; using ${id}.`;
    }
  }
  const entry = available.find((m) => m.id === id) ?? (id ? undefined : available.find((m) => m.id === catalog.defaultModel));
  const allowed = entry?.efforts?.length ? entry.efforts : catalog.efforts;
  let level = effort;
  if (effort && allowed?.length) {
    level = allowed.find((e) => effortKey(e) === effortKey(effort));
    if (!level) {
      return { ok: false, error: `${id ?? 'The default model'} does not take effort '${effort}'. It takes: ${allowed.join(', ')}.` };
    }
  }
  return { ok: true, ...(id ? { model: id } : {}), ...(level ? { effort: level } : {}), ...(note ? { note } : {}) };
}

/**
 * A delegation's model and effort: the name comes from a model's own wording,
 * so one that matches nothing is refused with the choices, and a call that
 * names no effort gets the provider's delegate default. That default never
 * refuses a run: on a model that lacks it, the model's own default runs.
 */
export async function resolveDelegateModel(
  provider: CodingProvider,
  model: string | undefined,
  effort: string | undefined,
  catalogOf: (provider: CodingProvider) => Promise<ExecutorModelCatalog> = getExecutorModels,
): Promise<ResolvedCodingModel> {
  const fallback = effort ? undefined : DEFAULT_DELEGATE_EFFORTS[provider];
  const chosen = await resolveCodingModel(provider, model, effort ?? fallback, catalogOf, { unknownModel: 'refuse' });
  if (chosen.ok || !fallback) return chosen;
  return resolveCodingModel(provider, model, undefined, catalogOf, { unknownModel: 'refuse' });
}
