import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join, sep, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { gzipSync, gunzipSync } from 'node:zlib';
import { CLAUDE_BIN } from './tiers.mjs';

// C4 (spec §6.1): retention-contract stamps every score.json must carry going forward.
// 'index' = counts toward the public Index/Directory; 'anchor'/'test' are validation-only
// runs that must NEVER land under an audits* root (mechanical enforcement below).
const TARGET_CLASSES = new Set(['index', 'anchor', 'test']);

// B5 (spec B9, §5.4): a `scored` status must be impossible without evidence — a legacy
// artifact once shipped status:"scored" with comprehension 0 and zero quiz evidence.
// `unreachable`/`blocked` are first-class OFF-LADDER statuses (reason + receipts, no
// band, no overall) — never `scored`, never a tier. This is the belt (harness-side);
// aggregate-v2.mjs's exporter throw is the suspenders.
const KNOWN_STATUSES = new Set(['scored', 'insufficient-coverage', 'unreachable', 'blocked']);

function isValidRunLike(run) {
  return Array.isArray(run?.results) && run.results.length > 0 && run.results.every((r) => r?.error == null);
}

function hasValidRun(traces) {
  return (traces?.tiers ?? []).some((t) => (t.runs ?? []).some(isValidRunLike));
}

function hasQuizEvidence(traces) {
  return (traces?.tiers ?? []).some((t) => (t.runs ?? []).some((r) => Array.isArray(r?.results) && r.results.length > 0));
}

/** Pure integrity gate: throws unless the status/evidence pairing is defensible.
 *   status === 'scored'            ⟹ ≥1 valid run in traces AND comprehension.score
 *                                     != null AND ≥1 tier run with non-empty results.
 *   status ∈ {'unreachable',
 *              'blocked'}          ⟹ carries reason + receipts, publishes overall:
 *                                     null, and carries no grade/bandId value.
 *   any other status               ⟹ throws — the status string itself is unknown.
 *  Called from writeArtifacts (belt); aggregate-v2.mjs re-checks new-schema rows at
 *  export time (suspenders). */
export function assertScoreIntegrity(score, traces) {
  const slug = score?.slug ?? '?';
  const status = score?.status;
  if (!KNOWN_STATUSES.has(status)) {
    throw new Error(`assertScoreIntegrity: unknown status "${status}" for slug ${slug}`);
  }
  if (status === 'scored') {
    if (!hasValidRun(traces)) {
      throw new Error(`assertScoreIntegrity: slug ${slug} status "scored" but traces has no valid run`);
    }
    if (score.comprehension?.score == null) {
      throw new Error(`assertScoreIntegrity: slug ${slug} status "scored" but comprehension.score is null`);
    }
    if (!hasQuizEvidence(traces)) {
      throw new Error(`assertScoreIntegrity: slug ${slug} status "scored" but no tier run carries quiz evidence`);
    }
    return;
  }
  if (status === 'unreachable' || status === 'blocked') {
    if (!score.reason) {
      throw new Error(`assertScoreIntegrity: slug ${slug} status "${status}" missing reason`);
    }
    if (score.receipts == null) {
      throw new Error(`assertScoreIntegrity: slug ${slug} status "${status}" missing receipts`);
    }
    if (score.overall != null) {
      throw new Error(`assertScoreIntegrity: slug ${slug} status "${status}" must publish overall: null`);
    }
    if (score.grade != null || score.bandId != null) {
      throw new Error(`assertScoreIntegrity: slug ${slug} status "${status}" must not carry a grade/bandId`);
    }
  }
  // 'insufficient-coverage': no additional contract to check here — insufficientReason
  // carries the story and overall/grade are already null by construction upstream.
}

/** Writes the v2 output set to audits-v2/<slug>/. NEVER writes under the live audits/ tree.
 *  C4 (spec §6.1, master retention constraint, mechanically enforced): score.targetClass is
 *  REQUIRED and must be one of TARGET_CLASSES; any targetClass other than 'index' (anchor,
 *  test — validation-only runs) must NEVER land under a path with an 'audits*' segment,
 *  regardless of which named root. This is the belt for the master rule "never write to
 *  audits/ or audits-v2/ from 3.0 validation tooling" — the suspenders is reviewer discipline. */
export function writeArtifacts(outRoot, slug, { score, traces, manifest, groundTruth }) {
  const segments = outRoot.split(sep);
  if (segments.includes('audits') && !segments.includes('audits-v2')) {
    throw new Error(`refusing to write outside audits-v2: ${outRoot}`);
  }
  const targetClass = score?.targetClass;
  if (!TARGET_CLASSES.has(targetClass)) {
    throw new Error(`writeArtifacts: score.targetClass must be one of ${[...TARGET_CLASSES].join('|')} (got ${JSON.stringify(targetClass)}) for slug ${score?.slug ?? slug}`);
  }
  // C4 REVIEW FIX: resolve path first, then check case-insensitive substring per segment
  // (prevents mid-string bypass like 'my-audits-v2-copy' and case-variant bypass like 'AUDITS-V2')
  const resolvedSegments = resolve(outRoot).split(sep);
  const touchesAudits = resolvedSegments.some((s) => s.toLowerCase().includes('audits'));
  if (targetClass !== 'index' && touchesAudits) {
    throw new Error(`writeArtifacts: targetClass "${targetClass}" may not write under an audits* root (${outRoot})`);
  }
  // Q1/R12 firewall (2026-07-28 relock): the published Index is CLI-canonical
  // (environment-conditioning ruling) — an index-class artifact landing under an audits*
  // root must carry the reference environment's provider stamp. Product/API-environment
  // scans are diagnostics and may never reach publication paths, whatever their
  // targetClass claims. Strict on purpose (missing stamp also refuses): every harness
  // write stamps score.model. Belt here; suspenders = aggregate-v2.mjs's
  // assertCliProvenance at export time.
  if (targetClass === 'index' && touchesAudits && score?.model?.provider !== 'claude-cli') {
    throw new Error(`writeArtifacts: index-class artifact under an audits* root requires model.provider "claude-cli" (got ${JSON.stringify(score?.model?.provider)}) for slug ${score?.slug ?? slug}`);
  }
  assertScoreIntegrity(score, traces);
  const dir = join(outRoot, slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'score.json'), JSON.stringify(score, null, 2) + '\n');
  // C4 (spec §6.6, §6.9): traces carry raw model text per task now (quiz.mjs raw/rawChunks)
  // — gzip level 9 keeps the per-slug trace-repo footprint inside the ~1.5MB/slug budget.
  writeFileSync(join(dir, 'traces.json.gz'), gzipSync(Buffer.from(JSON.stringify(traces, null, 2) + '\n'), { level: 9 }));
  writeFileSync(join(dir, 'corpus-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(dir, 'ground-truth.json'), JSON.stringify(groundTruth, null, 2) + '\n');
  return dir;
}

/** Reads traces for a written artifact dir, tolerating both the current gzip format and the
 *  legacy plain traces.json (196 pre-C4 artifacts). Prefers the .gz file when both exist. */
export function readTraces(dir) {
  const gzPath = join(dir, 'traces.json.gz');
  if (existsSync(gzPath)) {
    return JSON.parse(gunzipSync(readFileSync(gzPath)).toString('utf8'));
  }
  return JSON.parse(readFileSync(join(dir, 'traces.json'), 'utf8'));
}

/** C5 (spec §6.7): pure per-stage token/cost accumulator — the measured cost model is a
 *  scanning byproduct, not a separate estimation pass. Sums the four token fields
 *  (missing field on a record -> 0) across `records`; costUsd sums only the non-null
 *  entries and stays null when EVERY record's costUsd is null (a CLI/ollama-only stage,
 *  or an empty stage like discovery which makes no model calls) — never fabricates a
 *  cost from an unpriced or absent call. Exported for unit testing and for scan-v2.mjs's
 *  per-stage + total rollup. */
export function sumUsage(records) {
  let tokensIn = 0, tokensOut = 0, cacheRead = 0, cacheCreation = 0;
  let costUsd = null;
  for (const r of records ?? []) {
    tokensIn += r?.tokensIn ?? 0;
    tokensOut += r?.tokensOut ?? 0;
    cacheRead += r?.cacheRead ?? 0;
    cacheCreation += r?.cacheCreation ?? 0;
    if (r?.costUsd != null) costUsd = (costUsd ?? 0) + r.costUsd;
  }
  return { tokensIn, tokensOut, cacheRead, cacheCreation, costUsd };
}

const TELEMETRY_KEYS = ['tokensIn', 'tokensOut', 'cacheRead', 'cacheCreation',
  'resolvedModel', 'numTurns', 'durationMs', 'costUsd', 'permissionDenials',
  'applicableCount', 'batchSize',
  // D1 (spec §6.6): condition ('standard' | 'tool-assisted') is a run-level field on
  // runQuiz's return; per-task toolTranscript/toolLimitHit already flow through
  // unchanged since runRecord stores run.results wholesale.
  'condition'];

function runRecord(run) {
  const rec = { results: run.results };
  for (const k of TELEMETRY_KEYS) rec[k] = run[k] ?? null;
  return rec;
}

/** 2.3.1: traces keep run-level token totals + call telemetry (closes calibration
 *  limitation L1 — runQuiz always computed these; scan-v2 used to drop them).
 *  3.0 (B1, spec B7, red-team R-10): closedBookRuns is an ARRAY of runQuiz results
 *  (majority-of-n contamination control, was a single run) — traces.closedBook is
 *  now an array of run records, one per closed-book run (traces schema change).
 *  3.0 (B3, spec B6): each tier record also carries its OWN closedBookRuns array —
 *  every tier now runs its own per-tier contamination control (reference tier's B1
 *  runs are reused, not re-run); optional on the tier record for backward-compat with
 *  callers that don't pass one. */
export function buildTraces({ slug, harnessVersion, environment, closedBookRuns, tierSummaries }) {
  return {
    slug, harnessVersion, environment,
    closedBook: (closedBookRuns ?? []).map(runRecord),
    tiers: tierSummaries.map((t) => ({
      tierId: t.tierId,
      medianPassRate: t.medianPassRate,
      runs: t.runs.map(runRecord),
      closedBookRuns: (t.closedBookRuns ?? []).map(runRecord),
    })),
  };
}

/** Environment stamp for published artifacts (multi-month batch provenance).
 *  Every field is best-effort: a missing tool yields null, never a throw. */
export function captureEnvironment() {
  const tryExec = (cmd, args, opts = {}) => {
    try { return execFileSync(cmd, args, { encoding: 'utf8', ...opts }).trim() || null; }
    catch { return null; }
  };
  const harnessDir = join(dirname(fileURLToPath(import.meta.url)), '..');
  return {
    harnessGitSha: tryExec('git', ['rev-parse', '--short', 'HEAD'], { cwd: harnessDir }),
    cliVersion: tryExec(CLAUDE_BIN, ['--version']),
    node: process.version,
    host: hostname(),
  };
}
