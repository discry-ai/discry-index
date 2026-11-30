#!/usr/bin/env node
/**
 * Instrument content hash — spec §6.5 pre-registration.
 *
 * `computeInstrumentHash(rootDir?)` hashes the byte-content of every file that
 * determines a scan's measurement semantics: scan-engine lib code, taskbanks,
 * config (minus the label-scheme cosmetic fields and pricing), and the two
 * harness entry files. The result is a single sha256 over the sorted list of
 * `(relpath, sha256(content))` pairs — stable across machines given an
 * identical checkout (content-hash only, no mtimes, LF as-is).
 *
 * Exclusions (documented, not accidental):
 *   - `config/pricing.json` is EXCLUDED entirely — prices are billing
 *     metadata, not measurement semantics. A price update must never bump
 *     the instrument hash / force a re-lock.
 *   - `config/label-scheme.json` is included as a PROJECTION: only
 *     `bandId`/`min` per band and the offLadder status keys survive hashing.
 *     `name`/`descriptor`/`color` (and offLadder `name`/`descriptor`) are
 *     stripped so a pure cosmetic rename (e.g. "Sharp" -> "Crisp") does NOT
 *     change the instrument hash — only edge (`min`) or bandId/status-key
 *     changes do, because those change what gets measured.
 *   - `config/tiers.json` is included as-is — model pins ARE measurement
 *     semantics (which model produces ground truth / runs the quiz).
 *
 * CLI:
 *   node instrument-hash.mjs            print hash + file count
 *   node instrument-hash.mjs --lock     write instrument-lock.json
 *   node instrument-hash.mjs --verify   recompute and diff against the lock
 *
 * NOTE: the lock ACT (deciding to run --lock for real, publishing the hash,
 * vendoring the file into git) is spec §9 step 3 — gated by the master plan's
 * checklist. This script is the machinery only.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = join(HERE, '..'); // projects/agent-experience

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// Globs we hash, expressed as (dir, filter) pairs — kept simple (no glob lib
// dependency) since the input set is small and enumerated explicitly per the
// brief rather than pattern-matched broadly.
function listLibFiles(root) {
  const dir = join(root, 'packages', 'scan-engine', 'lib');
  if (!existsSync(dir)) return [];

  // Recursive walk to collect all .mjs files in lib and subdirectories
  const files = [];
  function walk(currentDir) {
    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
        files.push(fullPath);
      }
    }
  }
  walk(dir);

  // Sort by relpath for determinism
  files.sort();
  return files;
}

function listJsonFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => join(dir, f));
}

/** Strip cosmetic fields from label-scheme.json so pure renames don't move
 * the instrument hash. Keeps bandId + min per band, and the offLadder status
 * keys (their presence/absence is measurement-relevant; name/descriptor is
 * not). Also keeps labelSchemeVersion + provisional — version bumps and the
 * provisional flag ARE part of what a scan means. */
function projectLabelScheme(json) {
  const parsed = JSON.parse(json);
  const projected = {
    labelSchemeVersion: parsed.labelSchemeVersion,
    provisional: parsed.provisional,
    bands: (parsed.bands ?? [])
      .map((b) => ({ bandId: b.bandId, min: b.min }))
      // sort by bandId so key ORDER in the source file can't move the hash
      .sort((a, b) => String(a.bandId).localeCompare(String(b.bandId))),
    offLadder: Object.keys(parsed.offLadder ?? {}).sort(),
  };
  return JSON.stringify(projected);
}

/** Build the (relpath -> content-to-hash) map for a given root, applying the
 * label-scheme projection and the pricing.json exclusion. Returns entries
 * sorted by relpath for determinism. */
function collectEntries(root) {
  const entries = [];

  for (const f of listLibFiles(root)) entries.push(f);
  for (const f of listJsonFiles(join(root, 'packages', 'scan-engine', 'taskbanks'))) entries.push(f);
  for (const f of listJsonFiles(join(root, 'packages', 'scan-engine', 'config'))) {
    if (relative(root, f).endsWith(join('config', 'pricing.json'))) continue; // excluded: billing, not semantics
    entries.push(f);
  }
  const harnessConfig = join(root, 'harness', 'config', 'harness.json');
  if (existsSync(harnessConfig)) entries.push(harnessConfig);
  const scanV2 = join(root, 'harness', 'scan-v2.mjs');
  if (existsSync(scanV2)) entries.push(scanV2);

  const pairs = entries.map((abs) => {
    const rel = relative(root, abs).split(sep).join('/'); // POSIX-normalize for cross-machine stability
    let content;
    if (rel === 'packages/scan-engine/config/label-scheme.json') {
      content = projectLabelScheme(readFileSync(abs, 'utf8'));
    } else {
      content = readFileSync(abs); // raw bytes — LF/CRLF as-is
    }
    return { path: rel, sha256: sha256(content) };
  });

  pairs.sort((a, b) => a.path.localeCompare(b.path));
  return pairs;
}

/** computeInstrumentHash(rootDir?) -> { instrumentHash, files }
 * `rootDir` defaults to the real projects/agent-experience checkout;
 * tests pass a tmpdir fixture tree with the same relative layout. */
export function computeInstrumentHash(rootDir = DEFAULT_ROOT) {
  const files = collectEntries(rootDir);
  const digestInput = files.map((f) => `${f.path}\0${f.sha256}`).join('\n');
  const instrumentHash = sha256(digestInput);
  return { instrumentHash, files };
}

export function readVersions(rootDir = DEFAULT_ROOT) {
  const harnessConfig = JSON.parse(readFileSync(join(rootDir, 'harness', 'config', 'harness.json'), 'utf8'));
  const labelScheme = JSON.parse(readFileSync(join(rootDir, 'packages', 'scan-engine', 'config', 'label-scheme.json'), 'utf8'));
  // taskBankVersion: not centralized in one file — every taskbank/*.json carries its own
  // `taskBankVersion`; they're expected to move in lockstep. Read the first one found.
  const taskbankDir = join(rootDir, 'packages', 'scan-engine', 'taskbanks');
  let taskBankVersion = null;
  for (const f of listJsonFiles(taskbankDir)) {
    try {
      const parsed = JSON.parse(readFileSync(f, 'utf8'));
      if (parsed.taskBankVersion) { taskBankVersion = parsed.taskBankVersion; break; }
    } catch { /* not a taskbank-shaped file, skip */ }
  }
  return {
    harnessVersion: harnessConfig.harnessVersion,
    taskBankVersion,
    labelSchemeVersion: labelScheme.labelSchemeVersion,
  };
}

export function lockPath(rootDir = DEFAULT_ROOT) {
  return join(rootDir, 'instrument-lock.json');
}

export function writeLock(rootDir = DEFAULT_ROOT) {
  const { instrumentHash, files } = computeInstrumentHash(rootDir);
  const versions = readVersions(rootDir);
  const lock = {
    instrumentHash,
    lockedAt: new Date().toISOString(),
    ...versions,
    files,
  };
  writeFileSync(lockPath(rootDir), `${JSON.stringify(lock, null, 2)}\n`);
  return lock;
}

/** verifyLock(rootDir?) -> { match, computed, locked, diff } — diff lists
 * files whose hash changed, plus added/removed relpaths. No lock file ->
 * throws (callers that want the "no lock = run normally" behavior check
 * existsSync(lockPath()) themselves, e.g. scan-v2.mjs). */
export function verifyLock(rootDir = DEFAULT_ROOT) {
  const lock = JSON.parse(readFileSync(lockPath(rootDir), 'utf8'));
  const { instrumentHash: computed, files: computedFiles } = computeInstrumentHash(rootDir);
  const match = computed === lock.instrumentHash;
  const lockedByPath = new Map(lock.files.map((f) => [f.path, f.sha256]));
  const computedByPath = new Map(computedFiles.map((f) => [f.path, f.sha256]));
  const changed = [];
  const added = [];
  const removed = [];
  for (const [path, hash] of computedByPath) {
    if (!lockedByPath.has(path)) added.push(path);
    else if (lockedByPath.get(path) !== hash) changed.push(path);
  }
  for (const path of lockedByPath.keys()) {
    if (!computedByPath.has(path)) removed.push(path);
  }
  return { match, computed, locked: lock.instrumentHash, diff: { changed, added, removed } };
}

// --- CLI ---------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--lock')) {
    const lock = writeLock();
    console.log(`locked: ${lock.instrumentHash} (${lock.files.length} files) -> ${lockPath()}`);
    return;
  }
  if (args.includes('--verify')) {
    if (!existsSync(lockPath())) {
      console.error(`no lock file at ${lockPath()} — nothing to verify`);
      process.exit(1);
    }
    const result = verifyLock();
    if (result.match) {
      console.log(`match: ${result.computed}`);
      process.exit(0);
    }
    console.error(`MISMATCH: locked ${result.locked} != computed ${result.computed}`);
    if (result.diff.changed.length) console.error(`  changed: ${result.diff.changed.join(', ')}`);
    if (result.diff.added.length) console.error(`  added:   ${result.diff.added.join(', ')}`);
    if (result.diff.removed.length) console.error(`  removed: ${result.diff.removed.join(', ')}`);
    process.exit(1);
  }
  const { instrumentHash, files } = computeInstrumentHash();
  console.log(`${instrumentHash} (${files.length} files)`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
