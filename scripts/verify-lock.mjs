#!/usr/bin/env node
// Verify the published instrument against instrument-lock.json.
//
//   node scripts/verify-lock.mjs
//
// Passes when:
//   - the per-file list in instrument-lock.json hashes to its own instrumentHash;
//   - every locked file in this repo matches its sha256 in the lock;
//   - every locked file absent from this repo is a task bank (held out), and no task bank is present;
//   - every file listed in PUBLISHED-EXCEPTIONS.json matches its recorded published sha256,
//     and that record names the locked hash it replaces.
// Hashing follows the lock's own method: sha256 of the raw bytes, except
// packages/scan-engine/config/label-scheme.json, which is hashed as a projection
// (band ids and edges kept, display names and colours dropped).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TASKBANKS = 'packages/scan-engine/taskbanks/';
const LABEL_SCHEME = 'packages/scan-engine/config/label-scheme.json';
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** The lock's label-scheme projection, unchanged from the hashing code the lock was made with. */
export function projectLabelScheme(json) {
  const parsed = JSON.parse(json);
  const projected = {
    labelSchemeVersion: parsed.labelSchemeVersion,
    provisional: parsed.provisional,
    bands: (parsed.bands ?? [])
      .map((b) => ({ bandId: b.bandId, min: b.min }))
      .sort((a, b) => String(a.bandId).localeCompare(String(b.bandId))),
    offLadder: Object.keys(parsed.offLadder ?? {}).sort(),
  };
  return JSON.stringify(projected);
}

function hashFile(root, path) {
  const abs = join(root, path);
  return path === LABEL_SCHEME ? sha256(projectLabelScheme(readFileSync(abs, 'utf8'))) : sha256(readFileSync(abs));
}

export function verifyLock(root) {
  const lock = JSON.parse(readFileSync(join(root, 'instrument-lock.json'), 'utf8'));
  const exPath = join(root, 'PUBLISHED-EXCEPTIONS.json');
  const exceptions = existsSync(exPath) ? JSON.parse(readFileSync(exPath, 'utf8')).exceptions ?? [] : [];
  const failures = [];

  const digest = sha256(lock.files.map((f) => `${f.path}\0${f.sha256}`).join('\n'));
  if (digest !== lock.instrumentHash) failures.push(`instrumentHash: the file list hashes to ${digest}, the lock says ${lock.instrumentHash}`);

  const locked = new Map(lock.files.map((f) => [f.path, f.sha256]));
  const byPath = new Map(exceptions.map((e) => [e.path, e]));
  for (const e of exceptions) {
    if (!locked.has(e.path)) failures.push(`exception for a file the lock does not list: ${e.path}`);
    else if (e.lockedSha256 !== locked.get(e.path)) failures.push(`exception ${e.path}: lockedSha256 does not match the lock`);
  }

  let verified = 0;
  let heldOut = 0;
  let disclosed = 0;
  for (const [path, expected] of locked) {
    const present = existsSync(join(root, path));
    if (path.startsWith(TASKBANKS)) {
      if (present) failures.push(`task bank must not be published: ${path}`);
      else heldOut += 1;
      continue;
    }
    if (!present) { failures.push(`missing: ${path}`); continue; }
    const actual = hashFile(root, path);
    const ex = byPath.get(path);
    if (ex) {
      if (actual === ex.publishedSha256) disclosed += 1;
      else failures.push(`changed: ${path} (disclosed exception expects ${ex.publishedSha256}, found ${actual})`);
    } else if (actual === expected) {
      verified += 1;
    } else {
      failures.push(`changed: ${path} (lock ${expected}, found ${actual})`);
    }
  }

  const summary = `verified ${verified} of ${locked.size} locked files; ${heldOut} held out; ${disclosed} disclosed exceptions`;
  return { failures, summary, verified, heldOut, disclosed };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const { failures, summary } = verifyLock(root);
  for (const f of failures) console.error(`FAIL ${f}`);
  console.log(summary);
  process.exit(failures.length ? 1 : 0);
}
