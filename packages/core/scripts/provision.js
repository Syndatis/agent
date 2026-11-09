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

/**
 * Why an installed copy cannot be what anyone intended, or null when it can.
 *
 * Only a file that is unusable as it stands counts: a prompt that is empty or
 * blank (`runPersonaSubagent` refuses it as "no usable system prompt") or a
 * `.json` file that does not parse. Such a file carries no local edit worth
 * keeping, so provisioning may replace it without `--force-overwrite`; a
 * valid file that merely differs from the shipped one is never touched.
 */
export function brokenReason(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return `unreadable (${error.code ?? error.message})`;
  }
  if (!text.trim()) return text.length === 0 ? 'empty' : 'blank';
  if (file.endsWith('.json')) {
    try {
      JSON.parse(text);
    } catch {
      return 'not valid JSON';
    }
  }
  return null;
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
 * left alone unless `force` is set. The exception is an installed copy that
 * is broken (`brokenReason`) while the shipped one is not: it is replaced and
 * reported as repaired. A 0-byte `prompts/researcher.txt` once stayed broken
 * through every install, because nothing here read an existing file. Used for
 * prompts and workflows, which have no identity beyond their filename.
 */
export function provisionByName(
  { label, sourceDir, destDir, filter = (_file) => true, force = false, log = console.log },
) {
  const result = { copied: [], skipped: [], overwritten: [], repaired: [] };
  if (!fs.existsSync(sourceDir)) return result;
  ensureDir(destDir, log);

  for (const file of fs.readdirSync(sourceDir).sort()) {
    if (!filter(file)) continue;
    const source = path.join(sourceDir, file);
    const dest = path.join(destDir, file);
    const exists = fs.existsSync(dest);
    const broken = exists && !force ? brokenReason(dest) : null;
    if (exists && !force && (!broken || broken.startsWith('unreadable') || brokenReason(source))) {
      log(`${label} already exists: ${file}`);
      result.skipped.push(file);
      continue;
    }
    try {
      fs.copyFileSync(source, dest);
      if (broken) {
        log(`Repaired ${label}: ${file} (installed copy was ${broken})`);
        result.repaired.push(file);
      } else if (exists) {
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
  const result = { copied: [], skipped: [], overwritten: [], removed: [], migrated: [], repaired: [] };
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
    // Not indexed under this id, yet the canonical path is taken. An unusable
    // file there is repaired (it is what made the persona unloadable); one
    // that parses declares another id, and is the user's to sort out.
    const occupied = !existing && fs.existsSync(dest);
    const broken = occupied ? brokenReason(dest) ?? (readPersonaId(dest) ? null : 'missing an id') : null;
    if (occupied && !force && (!broken || broken.startsWith('unreadable'))) {
      log(`Skipping persona '${id}': ${broken ?? `${path.basename(dest)} declares another id`}`);
      result.skipped.push(file);
      continue;
    }
    try {
      fs.copyFileSync(source, dest);
      if (broken) {
        log(`Repaired persona '${id}' (installed copy was ${broken})`);
        result.repaired.push(file);
      } else if (existing || occupied) {
        log(`Overwrote persona '${id}' (--force-overwrite)`);
        result.overwritten.push(file);
        // A stale file under a different name still claims this id, which
        // is the duplicate we were asked to resolve.
        if (existing && path.resolve(existing) !== path.resolve(dest)) {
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

function sameBytes(a, b) {
  return fs.readFileSync(a).equals(fs.readFileSync(b));
}

/**
 * How installed copies stand against the shipped ones, matched by name.
 * Writes nothing. Each finding is `{ file, status, detail? }` with status
 * `missing` (not installed), `broken` (see `brokenReason`), `extra` (not shipped) or `differs`
 * (installed and valid, but not byte-identical: possibly a local edit).
 * Files that match are counted, not listed.
 */
export function checkByName({ sourceDir, destDir, filter = (_file) => true }) {
  const result = { findings: [], same: 0 };
  if (!fs.existsSync(sourceDir)) return result;
  for (const file of fs.readdirSync(sourceDir).sort()) {
    if (!filter(file)) continue;
    const source = path.join(sourceDir, file);
    const dest = path.join(destDir, file);
    if (!fs.existsSync(dest)) {
      result.findings.push({ file, status: 'missing' });
      continue;
    }
    const broken = brokenReason(dest);
    if (broken) result.findings.push({ file, status: 'broken', detail: broken });
    else if (sameBytes(source, dest)) result.same += 1;
    else result.findings.push({ file, status: 'differs' });
  }
  if (fs.existsSync(destDir)) {
    for (const file of fs.readdirSync(destDir).sort()) {
      if (filter(file) && !fs.existsSync(path.join(sourceDir, file))) {
        result.findings.push({ file, status: 'extra' });
      }
    }
  }
  return result;
}

/** `checkByName` for personas, matched on the id they declare. */
export function checkPersonas({ sourceDir, destDir }) {
  const result = { findings: [], same: 0 };
  if (!fs.existsSync(sourceDir)) return result;
  const installed = indexPersonaIds(destDir);
  const expected = new Set();
  for (const file of fs.readdirSync(sourceDir).sort()) {
    if (!file.endsWith('.json')) continue;
    const source = path.join(sourceDir, file);
    const id = readPersonaId(source);
    if (!id) continue;
    expected.add(id);
    const existing = installed.get(id);
    if (!existing) {
      const canonical = path.join(destDir, `${id}.json`);
      if (!fs.existsSync(canonical)) {
        result.findings.push({ file, status: 'missing' });
        continue;
      }
      const broken = brokenReason(canonical) ?? (readPersonaId(canonical) ? null : 'missing an id');
      result.findings.push(
        broken
          ? { file, status: 'broken', detail: broken }
          : { file, status: 'missing', detail: `${id}.json declares another id` },
      );
      continue;
    }
    const where = path.basename(existing);
    if (sameBytes(source, existing)) result.same += 1;
    else {
      result.findings.push({
        file,
        status: 'differs',
        ...(where === file ? {} : { detail: `installed as ${where}` }),
      });
    }
  }
  if (fs.existsSync(destDir)) {
    for (const file of fs.readdirSync(destDir).sort()) {
      if (!file.endsWith('.json')) continue;
      const full = path.join(destDir, file);
      const id = readPersonaId(full);
      if ((!id && !expected.has(file.slice(0, -5))) || (id && !expected.has(id))) {
        result.findings.push({ file, status: 'extra' });
      } else if (id && installed.get(id) !== full) {
        result.findings.push({ file, status: 'extra', detail: `duplicate id '${id}'` });
      }
    }
  }
  return result;
}
