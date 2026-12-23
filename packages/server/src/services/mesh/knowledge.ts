/** Knowledge between instances: what this one hands out, and filing what another sent. */
import * as os from 'node:os';

import { delocalize, type LocalContext, shareRefusal } from '@syndatis-agent/core/plugins/builtin/knowledge-base/delocalize';
import {
  DEFAULT_MIN_RELEVANCE, getWorkspaceRegistry, isClaim, type KnowledgeAccess, type KnowledgeBase, type KnowledgeEntry, type MeshArticle,
  type MeshKnowledgeCatalog, type MeshKnowledgeImport, openKnowledgeBase, type Project,
} from '@syndatis-agent/core/services';

import { MeshRequestError } from './router.js';
import type { MeshSharing } from './settings.js';

const MAX_ANSWERS = 12;
const DEFAULT_ANSWERS = 4;
const MAX_ARTICLES = 200;
const DEFAULT_ARTICLES = 50;
const MAX_CATALOG_TOPICS = 500;
/** Read from the base before filtering by what is shared. */
const OWNER_LIMIT = 500;

export interface MeshKnowledgeOptions {
  sharing: () => MeshSharing;
  /** Folders sessions have worked in. */
  workingDirectories?: () => Promise<string[]>;
  open?: () => Promise<KnowledgeAccess>;
  projects?: () => Project[];
}

export interface MeshArticleBatch {
  articles: MeshArticle[];
  withheld: number;
  omitted: number;
}

const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;

export class MeshKnowledge {
  constructor(private readonly options: MeshKnowledgeOptions) {}

  private async base(): Promise<KnowledgeBase> {
    if (!this.options.sharing().knowledge) throw new MeshRequestError('That instance does not share its knowledge.');
    return this.openBase('there');
  }

  private async openBase(where: 'here' | 'there'): Promise<KnowledgeBase> {
    const { kb } = await (this.options.open ?? openKnowledgeBase)();
    if (!kb) throw new MeshRequestError(`The knowledge base ${where} is not available.`, 503);
    return kb;
  }

  /** The projects whose knowledge is shared: the ones chosen, less any marked restricted or archived. */
  private sharedProjects(): Project[] {
    const chosen = new Set(this.options.sharing().projects);
    const all = this.options.projects?.() ?? getWorkspaceRegistry().listProjects();
    return all.filter((p) => chosen.has(p.id) && !p.restricted && !p.archived);
  }

  // ---- handing out ----

  async catalog(): Promise<MeshKnowledgeCatalog> {
    const kb = await this.base();
    const projects = this.sharedProjects();
    const counts = new Map<string, number>(projects.map((p) => [p.id, 0]));
    const topics = new Map<string, { type: string; topic: string; count: number }>();
    for (const row of await kb.liveMetadata()) {
      if (!isClaim(row) || !this.isShared(row, projects)) continue;
      if (row.scopeId) counts.set(row.scopeId, (counts.get(row.scopeId) ?? 0) + 1);
      const key = `${row.type}/${row.topic}`;
      const known = topics.get(key);
      if (known) known.count += 1;
      else topics.set(key, { type: row.type, topic: row.topic, count: 1 });
    }
    const context = await this.localContext();
    return {
      // A topic that is itself a local detail (a host name, a path) is not listed.
      topics: [...topics.values()].filter((t) => delocalize(t.topic, context) === t.topic && !shareRefusal(t.topic))
        .sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic)).slice(0, MAX_CATALOG_TOPICS),
      projects: projects.map((p) => ({ id: p.id, name: p.name, count: counts.get(p.id) ?? 0 })),
    };
  }

  async answer(input: unknown): Promise<MeshArticleBatch> {
    const raw = (input ?? {}) as Record<string, unknown>;
    const question = text(raw.question, 2_000);
    if (!question) throw new MeshRequestError('A question is required.', 400);
    const limit = clamp(raw.limit, DEFAULT_ANSWERS, MAX_ANSWERS);
    const kb = await this.base();
    const found = await this.search(kb, question, text(raw.topic, 200));
    const batch = await this.prepare(found.slice(0, limit));
    return { ...batch, omitted: 0 };
  }

  async articles(input: unknown): Promise<MeshArticleBatch> {
    const raw = (input ?? {}) as Record<string, unknown>;
    const [topic, project, question] = [text(raw.topic, 200), text(raw.project, 200), text(raw.question, 2_000)];
    if ([topic, project, question].filter(Boolean).length !== 1) throw new MeshRequestError('Name exactly one of topic, project and question.', 400);
    const limit = clamp(raw.limit, DEFAULT_ARTICLES, MAX_ARTICLES);
    const kb = await this.base();
    const projects = this.sharedProjects();
    let found: KnowledgeEntry[];
    if (project) {
      const wanted = projects.find((p) => p.id === project.toLowerCase() || p.name.toLowerCase() === project.toLowerCase());
      if (!wanted) throw new MeshRequestError(`No project '${project}' is shared there.`, 404);
      found = await kb.query({ scope: 'project', scopeId: wanted.id, includeAllScopes: true, limit: OWNER_LIMIT });
    } else if (topic) {
      found = await kb.query({ topic, includeAllScopes: true, limit: OWNER_LIMIT });
    } else {
      found = await this.search(kb, question!);
    }
    const shared = found.filter((e) => isClaim(e) && this.isShared(e, projects));
    const batch = await this.prepare(shared.slice(0, limit));
    return { ...batch, omitted: Math.max(0, shared.length - limit) };
  }

  private async search(kb: KnowledgeBase, question: string, topic?: string): Promise<KnowledgeEntry[]> {
    const projects = this.sharedProjects();
    // Asked for more than wanted: what is not shared falls out below.
    const found = await kb.query({ text: question, ...(topic ? { topic } : {}), includeAllScopes: true, minRelevance: DEFAULT_MIN_RELEVANCE, limit: 100 });
    return found.filter((e) => isClaim(e) && this.isShared(e, projects));
  }

  /** Global entries, and those of a shared project. A task's working notes never are. */
  private isShared(entry: Pick<KnowledgeEntry, 'scope' | 'scopeId'>, projects: Project[]): boolean {
    return entry.scope === 'global' || (entry.scope === 'project' && projects.some((p) => p.id === entry.scopeId));
  }

  private async localContext(): Promise<LocalContext> {
    const registered = (this.options.projects?.() ?? getWorkspaceRegistry().listProjects()).map((p) => p.defaultDirectory ?? '');
    const worked = await this.options.workingDirectories?.().catch(() => []) ?? [];
    return { directories: [...registered, ...worked].filter(Boolean), home: os.homedir(), hostname: os.hostname() };
  }

  private async prepare(entries: KnowledgeEntry[]): Promise<Omit<MeshArticleBatch, 'omitted'>> {
    const context = await this.localContext();
    const clean = (value: string) => delocalize(value, context);
    const articles: MeshArticle[] = [];
    let withheld = 0;
    for (const e of entries) {
      const article: MeshArticle = {
        id: e.id, type: e.type, topic: clean(e.topic), title: clean(e.title), content: clean(e.content),
        ...(e.evidence ? { evidence: clean(e.evidence) } : {}),
        confidence: e.confidence, updatedAt: e.updatedAt,
        // A tag with a colon is bookkeeping of this base (session:…, distinct-from:…, mesh-entry:…).
        tags: e.tags.filter((tag) => !tag.includes(':') && clean(tag) === tag),
        ...(e.relevance === undefined ? {} : { relevance: e.relevance }),
      };
      if (shareRefusal(article.topic, article.title, article.content, article.evidence, ...article.tags)) withheld += 1;
      else articles.push(article);
    }
    return { articles, withheld };
  }

  // ---- filing what another instance sent ----

  async file(batch: unknown, from: { id: string; name: string }, target: { scope: 'global' | 'project'; projectId?: string; taskId?: string }): Promise<MeshKnowledgeImport> {
    const raw = (batch ?? {}) as Partial<MeshArticleBatch>;
    const articles = Array.isArray(raw.articles) ? raw.articles.slice(0, MAX_ARTICLES) : [];
    const count = (value: unknown) => (Number.isSafeInteger(value) ? value as number : 0);
    const result: MeshKnowledgeImport = {
      instance: from.name, received: articles.length, added: [], duplicates: [], refused: [], withheld: count(raw.withheld), omitted: count(raw.omitted),
    };
    if (!articles.length) return result;
    const kb = await this.openBase('here');
    for (const article of articles) {
      const title = text(article?.title, 200);
      const content = text(article?.content, 20_000);
      const type = text(article?.type, 40);
      const topic = text(article?.topic, 200);
      if (!title || !content || !type || !topic) {
        result.refused.push({ title: title ?? '(no title)', reason: 'It is incomplete.' });
        continue;
      }
      const evidence = text(article.evidence, 2_000);
      const refusal = shareRefusal(title, content, evidence, topic);
      if (refusal) {
        result.refused.push({ title, reason: `Not filed: ${refusal}.` });
        continue;
      }
      const mark = `mesh-entry:${from.id.slice(0, 12)}:${text(article.id, 60) ?? ''}`;
      try {
        const [before] = await kb.query({ tag: mark, topic, includeAllScopes: true, includeSuperseded: true, limit: 1 });
        if (before) {
          result.duplicates.push({ title, duplicateOf: before.id });
          continue;
        }
        const tags = Array.isArray(article.tags) ? article.tags.filter((t): t is string => typeof t === 'string' && !t.includes(':')).slice(0, 20) : [];
        const added = await kb.addChecked({
          scope: target.scope, ...(target.scope === 'project' ? { scopeId: target.projectId } : {}),
          type, topic, title, content, ...(evidence ? { evidence } : {}),
          confidence: article.confidence === 'verified' || article.confidence === 'likely' ? article.confidence : 'unverified',
          tags: [...tags, 'mesh', mark], origin: `mesh:${from.name}`,
        }, { visibleTo: { projectId: target.projectId, taskId: target.taskId } });
        if (added.added) result.added.push({ id: added.entry.id, title });
        else result.duplicates.push({ title, duplicateOf: added.duplicateOf.id });
      } catch (error) {
        result.refused.push({ title, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return result;
  }
}

function clamp(value: unknown, fallback: number, max: number): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : fallback;
}
