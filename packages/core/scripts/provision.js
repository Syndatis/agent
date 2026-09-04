/**
 * Provisioning helpers for `install.js`.
 *
 * Kept in its own module — with no side effects on import — so the copy
 * rules can be tested. `install.js` itself runs its work at import time,
 * which makes it untestable by construction.
 */
import fs from 'fs';
import path from 'path';

/**
 * The persona id declared by a file, or null when it cannot be read.
 *
 * Personas are addressed by id, not by path: PersonaService resolves
 * `personas/<id>.json`. A hand-edited file whose name and id disagree is
 * therefore already broken, but it still occupies the id, so provisioning
 * has to notice it.
 */
export function readPersonaId(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof parsed?.id === 'string' && parsed.id ? parsed.id : null;
  } catch {
    return null;
  }
}

/** Map of persona id → absolute path, for every persona already installed. */
export function indexPersonaIds(personasDir) {
  const index = new Map();
  if (!fs.existsSync(personasDir)) return index;
  for (const file of fs.readdirSync(personasDir)) {
    if (!file.endsWith('.json')) continue;
    const full = path.join(personasDir, file);
    const id = readPersonaId(full);
    if (id && !index.has(id)) index.set(id, full);
  }
  return index;
}

function ensureDir(dir, log) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    log(`Created directory: ${dir}`);
  }
}

/**
 * Copy files from `sourceDir` to `destDir`, matched by name.
 *
 * A file that already exists is the user's — possibly edited — so it is
 * left alone unless `force` is set. Used for prompts and workflows, which
 * have no identity beyond their filename.
 */
export function provisionByName(
  { label, sourceDir, destDir, filter = (_file) => true, force = false, log = console.log },
) {
  const result = { copied: [], skipped: [], overwritten: [] };
  if (!fs.existsSync(sourceDir)) return result;
  ensureDir(destDir, log);

  for (const file of fs.readdirSync(sourceDir).sort()) {
    if (!filter(file)) continue;
    const dest = path.join(destDir, file);
    const exists = fs.existsSync(dest);
    if (exists && !force) {
      log(`${label} already exists: ${file}`);
      result.skipped.push(file);
      continue;
    }
    try {
      fs.copyFileSync(path.join(sourceDir, file), dest);
      if (exists) {
        log(`Overwrote ${label}: ${file}`);
        result.overwritten.push(file);
      } else {
        log(`Copied ${label}: ${file}`);
        result.copied.push(file);
      }
    } catch (error) {
      log(`Error copying ${file}: ${error.message}`);
    }
  }
  return result;
}

/**
 * Copy shipped personas, keyed on the id they declare rather than their
 * filename.
 *
 * Identity matters here in a way it does not for prompts: the same persona
 * can sit under a different filename (the UI generates ids like
 * `coder-gxhocw`), and copying a shipped definition alongside it would put
 * two personas with the same purpose — and possibly the same id — in the
 * picker. Skipping by name alone would miss that.
 *
 * Missing schema fields that carry shipped security policy are added without
 * replacing any local values. In particular, a legacy persona that predates
 * `allowedSubagents` inherits the shipped allow-list; an explicit empty array
 * remains an intentional deny-all configuration.
 *
 * With `force`, the shipped definition wins: it is written to its canonical
 * `<id>.json` path, and any other file claiming that id is removed, since
 * leaving it would keep a duplicate id in place.
 */
export function provisionPersonas(
  { sourceDir, destDir, force = false, log = console.log },
) {
  const result = { copied: [], skipped: [], overwritten: [], removed: [], migrated: [] };
  if (!fs.existsSync(sourceDir)) return result;
  ensureDir(destDir, log);

  const installed = indexPersonaIds(destDir);

  for (const file of fs.readdirSync(sourceDir).sort()) {
    if (!file.endsWith('.json')) continue;
    const source = path.join(sourceDir, file);
    const id = readPersonaId(source);
    if (!id) {
      log(`Skipping unreadable persona file: ${file}`);
      continue;
    }

    const existing = installed.get(id);
    if (existing && !force) {
      const shipped = JSON.parse(fs.readFileSync(source, 'utf8'));
      const local = JSON.parse(fs.readFileSync(existing, 'utf8'));
      const migratedFields = ['allowedSubagents', 'allowedNativeTools'].filter(
        (field) => local[field] === undefined && Array.isArray(shipped[field]),
      );
      if (migratedFields.length > 0) {
        for (const field of migratedFields) local[field] = shipped[field];
        fs.writeFileSync(existing, `${JSON.stringify(local, null, 2)}\n`);
        log(`Migrated persona '${id}': added ${migratedFields.join(', ')}`);
        result.migrated.push(file);
        continue;
      }

      const where = path.basename(existing);
      log(
        where === file
          ? `persona file already exists: ${file}`
          : `persona '${id}' already installed as ${where}; leaving it alone`,
      );
      result.skipped.push(file);
      continue;
    }

    const dest = path.join(destDir, `${id}.json`);
    try {
      fs.copyFileSync(source, dest);
      if (existing) {
        log(`Overwrote persona '${id}' (--force-overwrite)`);
        result.overwritten.push(file);
        // A stale file under a different name still claims this id, which
        // is the duplicate we were asked to resolve.
        if (path.resolve(existing) !== path.resolve(dest)) {
          fs.rmSync(existing, { force: true });
          log(`Removed superseded ${path.basename(existing)} (same id '${id}')`);
          result.removed.push(path.basename(existing));
        }
      } else {
        log(`Copied persona file: ${path.basename(dest)}`);
        result.copied.push(file);
      }
      installed.set(id, dest);
    } catch (error) {
      log(`Error copying ${file}: ${error.message}`);
    }
  }
  return result;
}
