/**
 * The taxonomy migration (migrate-taxonomy.ts) as a command. Build core
 * first (`pnpm --filter @syndatis-agent/core build`), then:
 *
 *   # What it would do, read straight from a SQLite tier (read-only; a copy is fine):
 *   node packages/core/dist/src/services/knowledge/migrate-taxonomy-cli.js --dry-run --sqlite <grizabella.db>
 *   # …or from the configured base's SQLite tier:
 *   node packages/core/dist/src/services/knowledge/migrate-taxonomy-cli.js --dry-run [--db-path <dir>]
 *   # Do it, through the engine, with the server stopped:
 *   node packages/core/dist/src/services/knowledge/migrate-taxonomy-cli.js --apply [--db-path <dir>]
 *
 * Options: `--out <file.json>` writes the whole plan (every change and every
 * borderline entry); `--all-borderline` prints every borderline entry;
 * `--samples <n>` sets how many examples each section prints; `--limit <n>`
 * applies only the first n changes (a staged run: the rest are left for the
 * next, which plans again and skips what is done).
 *
 * `--apply` goes through Grizabella, not around it: the graph tier keeps a
 * copy of every property, so writing SQLite alone would leave the two
 * disagreeing. It refuses while another engine has the same database open.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { FileService } from '../FileService.js';

import { GrizabellaClient } from './GrizabellaClient.js';
import { fromObject, KNOWLEDGE_OBJECT_TYPE } from './KnowledgeBase.js';
import { applyTaxonomyMigration, planTaxonomyMigration, renderTaxonomyPlan, type TaxonomyPlan } from './migrate-taxonomy.js';
import type { KnowledgeEntry, StoreObject } from './types.js';

import { resolveKnowledgeConfig } from './index.js';

interface Args {
  mode: 'dry-run' | 'apply';
  sqlite?: string;
  dbPath?: string;
  out?: string;
  allBorderline: boolean;
  samples: number;
  limit?: number;
}

const USAGE = 'usage: migrate-taxonomy-cli (--dry-run [--sqlite <file> | --db-path <dir>] | --apply [--db-path <dir>]) ' +
  '[--out <plan.json>] [--all-borderline] [--samples <n>] [--limit <n>]';

function parseArgs(argv: string[]): Args {
  const args: Args = { mode: 'dry-run', allBorderline: false, samples: 12 };
  let mode: Args['mode'] | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (!v) throw new Error(`${a} needs a value.\n${USAGE}`);
      return v;
    };
    if (a === '--dry-run') mode = 'dry-run';
    else if (a === '--apply') mode = 'apply';
    else if (a === '--sqlite') args.sqlite = value();
    else if (a === '--db-path') args.dbPath = value();
    else if (a === '--out') args.out = value();
    else if (a === '--all-borderline') args.allBorderline = true;
    else if (a === '--samples') args.samples = Number(value()) || args.samples;
    else if (a === '--limit') args.limit = Math.max(1, Math.floor(Number(value()))) || undefined;
    else throw new Error(`Unknown argument '${a}'.\n${USAGE}`);
  }
  if (!mode) throw new Error(USAGE);
  if (mode === 'apply' && args.sqlite) throw new Error('--apply works through the engine; --sqlite is for --dry-run only.');
  return { ...args, mode };
}

/** The plugin config file, as the server reads it, with its environment overrides. */
function knowledgeConfig() {
  const file = path.join(FileService.getSynagentDir(), 'plugins', 'knowledge-base.json');
  let pluginConfig: Record<string, unknown> = {};
  try {
    pluginConfig = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    // No file: the defaults.
  }
  return resolveKnowledgeConfig(pluginConfig, process.env);
}

/** Every live row of the scoped schema, read from a SQLite tier without the engine. */
export async function readSqliteEntries(file: string): Promise<KnowledgeEntry[]> {
  if (!fs.existsSync(file)) throw new Error(`No SQLite file at ${file}.`);
  // Loaded here, not at the top: node:sqlite is experimental on Node 22 and
  // warns when loaded, which nothing but this command should pay for.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const table = `ot_${KNOWLEDGE_OBJECT_TYPE.toLowerCase()}`;
    const rows = db.prepare(`SELECT * FROM "${table}" WHERE status IN ('active', 'conflict')`).all() as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const { id, weight: _weight, upsert_date: _date, ...properties } = row;
      return fromObject({ id: String(id), object_type_name: KNOWLEDGE_OBJECT_TYPE, properties });
    });
  } finally {
    db.close();
  }
}

/**
 * A Grizabella server already holding this database, if any: two engines on
 * one database corrupt it (the graph tier's WAL first). Linux only; elsewhere
 * the operator's word that the server is stopped is all there is.
 */
function engineHolding(dbPath: string): number | undefined {
  let pids: string[];
  try {
    pids = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p));
  } catch {
    return undefined;
  }
  const wanted = path.resolve(dbPath);
  for (const pid of pids) {
    if (Number(pid) === process.pid) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      if (cmd.some((part) => part.includes('grizabella')) && cmd.some((part) => part && path.resolve(part) === wanted)) {
        return Number(pid);
      }
    } catch {
      // Gone, or not ours to read.
    }
  }
  return undefined;
}

async function liveEntries(store: GrizabellaClient): Promise<KnowledgeEntry[]> {
  const rows: StoreObject[] = [
    ...(await store.findObjects(KNOWLEDGE_OBJECT_TYPE, { status: 'active' })),
    ...(await store.findObjects(KNOWLEDGE_OBJECT_TYPE, { status: 'conflict' })),
  ];
  return rows.map(fromObject);
}

function writePlan(file: string | undefined, plan: TaxonomyPlan): void {
  if (!file) return;
  fs.writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`);
  console.log(`\nWrote the whole plan to ${file}.`);
}

export async function runTaxonomyMigrationCli(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const config = knowledgeConfig();
  const dbPath = args.dbPath ?? config.dbPath;

  if (args.mode === 'dry-run') {
    const file = args.sqlite ?? path.join(dbPath, 'sqlite_data', 'grizabella.db');
    console.log(`Dry run against ${file} (read-only). Nothing is changed.\n`);
    const plan = planTaxonomyMigration(await readSqliteEntries(file));
    console.log(renderTaxonomyPlan(plan, { samples: args.samples, allBorderline: args.allBorderline }));
    writePlan(args.out, plan);
    return 0;
  }

  const holder = engineHolding(dbPath);
  if (holder) {
    console.error(`A Grizabella engine (pid ${holder}) has ${dbPath} open. Stop the server first.`);
    return 2;
  }
  console.log(`Applying to ${dbPath} through ${config.command}.\n`);
  const store = new GrizabellaClient({
    command: config.command,
    args: config.args,
    dbPath,
    useGpu: config.useGpu,
    startupTimeoutMs: config.startupTimeoutMs,
    requestTimeoutMs: config.requestTimeoutMs,
  });
  try {
    const plan = planTaxonomyMigration(await liveEntries(store));
    console.log(renderTaxonomyPlan(plan, { samples: args.samples, allBorderline: args.allBorderline }));
    writePlan(args.out, plan);
    const staged = args.limit !== undefined && args.limit < plan.changes.length
      ? { ...plan, changes: plan.changes.slice(0, args.limit) }
      : plan;
    console.log(`\nUpdating ${staged.changes.length} of ${plan.changes.length} entries in place…`);
    const result = await applyTaxonomyMigration(store, staged, (done, total) => {
      if (done % 100 === 0 || done === total) console.log(`  ${done}/${total}`);
    });
    console.log(`\nUpdated ${result.updated}; skipped ${result.skipped.length}; failed ${result.failed.length}.`);
    for (const s of result.skipped) console.log(`  skipped ${s.id}: ${s.reason}`);
    for (const f of result.failed) console.log(`  FAILED ${f.id}: ${f.error}`);
    return result.failed.length ? 1 : 0;
  } finally {
    await store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runTaxonomyMigrationCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
