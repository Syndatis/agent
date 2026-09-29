import type { CodingProvider, ExecutorModelCatalog } from '@syndatis-agent/session-view';

import { getExecutorModels } from '../ExecutorModels.js';

export type ResolvedCodingModel =
  | { ok: true; model?: string; effort?: string; note?: string }
  | { ok: false; error: string };

/** `xHigh`, `x-high`, `XHIGH` → `xhigh`. */
function effortKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Turn what a model (or the user it quotes) called a coding model — an id,
 * a display name, or a short name like `astra` for `gpt-6-astra` — into the
 * CLI's own id, and check the effort against what that model supports.
 * Several matches take the first in the CLI's own order (its newest), and say
 * so. Without a catalog (discovery failed) the name is passed through as a
 * custom id rather than refused.
 */
export async function resolveCodingModel(
  provider: CodingProvider,
  model: string | undefined,
  effort: string | undefined,
  catalogOf: (provider: CodingProvider) => Promise<ExecutorModelCatalog> = getExecutorModels,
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
    if (!loose.length) {
      return { ok: false, error: `No ${provider} model matches '${model}'. Available: ${available.map((m) => m.id).join(', ')}.` };
    }
    id = loose[0].id;
    if (loose.length > 1) note = `'${model}' matched ${loose.map((m) => m.id).join(', ')}; using ${id}.`;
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
