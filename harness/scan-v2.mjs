#!/usr/bin/env node
/**
 * Discry Score v2 scan — one API end-to-end.
 * Usage:
 *   node scan-v2.mjs --slug stripe --domain stripe.com --category payments \
 *     [--docs https://docs.stripe.com] [--github stripe] [--runs 1] [--tiers reference|all|<id,id,...>] [--batch-size N] \
 *     [--paradigm rest|graphql|mcp-first] [--targets-manifest path/to/scan-targets.json] [--unlocked]
 * Paradigm resolution: explicit --paradigm wins; else looked up by slug in the target
 * manifest (default: scoring/methodology-review/experiments/plan2-calibration/scan-targets.json);
 * else 'rest' + a stderr "paradigm-unclassified" warning.
 * Output: audits-v2/<slug>/{score,traces,corpus-manifest,ground-truth}.json
 * Compute: claude CLI (subscription) / local ollama only — never the metered API.
 * Instrument lock (spec §6.5): if ../instrument-lock.json exists and its hash disagrees
 * with the freshly-computed instrument hash, this refuses to run (hard fail) unless
 * --unlocked is passed. No lock file present = normal pre-lock operation.
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFetcher } from '../packages/scan-engine/lib/fetcher.mjs';
import { runDiscovery } from '../packages/scan-engine/lib/discovery.mjs';
import { assembleCorpus, assessDocsReachability } from '../packages/scan-engine/lib/corpus.mjs';
import { parseSpec } from '../packages/scan-engine/lib/spec.mjs';
import { loadTiers } from '../packages/scan-engine/lib/tiers.mjs';
import { loadTaskBank, UNIVERSAL_FACT_KEYS } from '../packages/scan-engine/lib/taskbank.mjs';
import { runDocsUnreachableFallback, classifyUnreachable } from '../packages/scan-engine/lib/fallback.mjs';
import { extractGroundTruthEnsembled } from '../packages/scan-engine/lib/extract.mjs';
import { adjudicateAbsence } from '../packages/scan-engine/lib/absence.mjs';
import { runQuiz, applicableTasks as applicableTasksFor } from '../packages/scan-engine/lib/quiz.mjs';
import { liftAdjustedAccuracy, contaminatedTaskIds, tierRequestPassRates, tokenEfficiencyScore, comprehensionScore, capabilityFloor, contextTokensProcessed, headlineScore, bandFor, loadLabelScheme, median, isValidRun, floorMedianPassRate, eligibleTaskIds, bootstrapComprehensionCI } from '../packages/scan-engine/lib/scoring.mjs';
import { writeArtifacts, buildTraces, captureEnvironment, sumUsage } from '../packages/scan-engine/lib/artifacts.mjs';
import { computeInstrumentHash, lockPath } from '../scripts/instrument-hash.mjs';
import { existsSync, readFileSync as readFileSyncLock } from 'node:fs';

// 2.3.1: provenance stamp on every artifact set (multi-month wider-test batch).
const environment = captureEnvironment();

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG = JSON.parse(readFileSync(join(HERE, 'config', 'harness.json'), 'utf8'));

// C7 (spec §6.5): pre-registration. Compute the instrument hash up front and refuse to
// run at all if a lock is vendored and the hashes disagree — a drifted instrument must
// never silently produce a "3.0" score.json. No lock file = normal pre-lock operation
// (the current state, until spec §9 step 3): stamp the hash, no warning. `--unlocked`
// is the deliberate escape hatch for pre-lock/post-drift experiments.
const { instrumentHash } = computeInstrumentHash(join(HERE, '..'));
const unlocked = process.argv.includes('--unlocked');
const projectLockPath = lockPath(join(HERE, '..'));
let unlockedOverride = false; // Flag: set when --unlocked passed AND lock exists AND hash mismatches
if (existsSync(projectLockPath) && !unlocked) {
  const lock = JSON.parse(readFileSyncLock(projectLockPath, 'utf8'));
  if (lock.instrumentHash !== instrumentHash) {
    console.error('INSTRUMENT LOCK MISMATCH — refusing to run.');
    console.error(`  locked:   ${lock.instrumentHash}`);
    console.error(`  computed: ${instrumentHash}`);
    console.error('The instrument has drifted since it was locked (spec §6.5/§9). Re-run');
    console.error('`node scripts/instrument-hash.mjs --verify` for a file-level diff, or pass');
    console.error('--unlocked to run anyway (pre-lock/post-drift experiments only).');
    process.exit(1);
  }
} else if (existsSync(projectLockPath) && unlocked) {
  // --unlocked passed AND lock exists: check if hash mismatches
  const lock = JSON.parse(readFileSyncLock(projectLockPath, 'utf8'));
  if (lock.instrumentHash !== instrumentHash) {
    unlockedOverride = true;
    console.error(`[WARNING] --unlocked: instrument hash mismatch. locked: ${lock.instrumentHash}, computed: ${instrumentHash}`);
  }
}

// C5 (spec §6.7): per-stage cost telemetry — the §10 cost model becomes a scanning
// byproduct instead of a separate estimation pass. `stages` names each producing stage;
// `total` is the sum of the five stage totals (sumUsage on stage-total records, same
// null-only-when-all-null contract as any other sumUsage call).
function buildCostTelemetry({ discovery, extraction, absence, closedBook, quiz }) {
  const stages = { discovery, extraction, absence, closedBook, quiz };
  return { ...stages, total: sumUsage(Object.values(stages)) };
}

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
}

const slug = arg('slug'), domain = arg('domain'), category = arg('category');
if (!slug || !domain || !category) {
  console.error('usage: scan-v2.mjs --slug <s> --domain <d> --category <c> [--docs url] [--github org] [--runs N] [--tiers reference|all|<id,id,...>] [--batch-size N]');
  process.exit(1);
}
// C4 (spec §6.1): every score.json must carry targetClass — 'index' (counts toward the
// public Index) is the default so ordinary batch scans need no new flag; 'anchor'/'test'
// are validation-only and writeArtifacts refuses to write them under any audits* root.
const TARGET_CLASSES = ['index', 'anchor', 'test'];
const targetClass = arg('target-class', 'index');
if (!TARGET_CLASSES.includes(targetClass)) {
  console.error(`usage: --target-class must be one of ${TARGET_CLASSES.join('|')} (got "${targetClass}")`);
  process.exit(1);
}
// C8 (spec §7.5): anchor/test scans redirect output away from audits-v2 (writeArtifacts
// already refuses non-index targetClasses under any audits* root). Default unchanged so
// ordinary batch scans (targetClass 'index') are unaffected.
const outRoot = arg('out-root', join(HERE, '..', 'audits-v2'));
// Track D lands the 'tool-assisted' condition; C4 stamps the field now so the schema is
// complete ahead of that work — every 3.0 score.json is 'standard' until then.
const condition = 'standard';
const edition = arg('edition', null); // e.g. '2026-08' — orchestrator-supplied, stamped only when provided
const runs = Number(arg('runs', CONFIG.runsPerTier));
const batchSize = Number(arg('batch-size', CONFIG.quizBatchSize ?? 1));
const tierArg = arg('tiers', 'all');
// 2.5.0 (R11 item 5): per-target docs paradigm. graphql targets get the universal-fact
// overlay (taskbanks/paradigm-overlays.json); the tag is published on score.json.
// A5 (3.0): paradigm is now target metadata, not a caller-supplied default. Resolution
// order: explicit --paradigm (experiments/overrides) → target's row in scan-targets.json
// (looked up by slug) → 'rest' + a stderr warning. Must not hard-depend on the manifest
// existing — a missing/unreadable file is a warning, not a crash.
const DEFAULT_MANIFEST = join(HERE, '..', 'scoring', 'methodology-review', 'experiments', 'plan2-calibration', 'scan-targets.json');
const manifestPath = arg('targets-manifest', DEFAULT_MANIFEST);
function readManifestTarget() {
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return manifest.targets?.find((t) => t.slug === slug) ?? null;
  } catch {
    return null;
  }
}
const manifestTarget = readManifestTarget();
function resolveParadigm() {
  const explicit = arg('paradigm');
  if (explicit) return { paradigm: explicit, source: 'cli-override' };
  if (!manifestTarget) {
    console.error(`paradigm-unclassified: could not read target manifest ${manifestPath} — defaulting to rest`);
    return { paradigm: 'rest', source: 'default-no-manifest' };
  }
  if (manifestTarget.paradigm) return { paradigm: manifestTarget.paradigm, source: 'target-metadata' };
  console.error(`paradigm-unclassified: no paradigm on record for slug "${slug}" — defaulting to rest`);
  return { paradigm: 'rest', source: 'default-unclassified' };
}
const { paradigm, source: paradigmSource } = resolveParadigm();
// B2 (spec B7): closed-book control names the API. Reuse the same manifest row as
// paradigm resolution; when the row is missing (manifest-less experiment runs), fall back
// to the CLI's own --slug/--domain args — closed-book must NEVER run unnamed in 3.0.
const apiIdentity = { name: manifestTarget?.displayName ?? slug, domain: manifestTarget?.domain ?? domain };

const fetcher = createFetcher({ timeoutMs: CONFIG.fetchTimeoutMs, userAgent: CONFIG.userAgent });
const bank = loadTaskBank(category, { paradigm });
const enabledTiers = loadTiers();
const reference = enabledTiers.find((t) => t.reference); // reference always from enabled set
const allTiers = tierArg === 'all' || tierArg === 'reference' ? enabledTiers : loadTiers({ ids: tierArg.split(',') });
const tiers = tierArg === 'reference' ? [reference] : allTiers;

// C2 (spec C10): pin provenance, stamped into EVERY score.json regardless of outcome —
// including the docs-unreachable early-exit below, which never runs a tier. All values
// come from config/the tier objects, never from a run outcome, so "no tier ran" still
// gets an honest pins block (config is what WOULD have been used).
const pins = {
  models: Object.fromEntries(tiers.map((t) => [t.id, t.model])),
  temperature: reference.provider === 'ollama' ? 0 : null, // Claude paths (cli/api) send none; ollama pins 0 in code (buildOllamaBody)
  closedBookRuns: CONFIG.closedBookRuns ?? 3,
  extractionRuns: CONFIG.extractionRuns ?? 1,
  quizBatchSize: CONFIG.quizBatchSize ?? 1,
  cliVersion: reference.cliVersion ?? null,
  systemPromptHash: reference.systemPromptHash ?? null, // recorded-not-pinnable (spec C10) — CC exposes no system-prompt digest
};

console.error(`[1/6] discovery checks for ${domain}…`);
const discovery = await runDiscovery({ domain, githubOrg: arg('github'), docsUrl: arg('docs') }, fetcher);

console.error('[2/6] loading spec…');
let specIndex = { valid: false, endpoints: [], authSchemes: [], docUrls: [] };
if (discovery.specUrl) {
  const res = await fetcher.fetchRaw(discovery.specUrl);
  if (res.ok) specIndex = parseSpec(res.body);
}

console.error(`[3/6] assembling corpus (budget ${CONFIG.contextBudgetTokens} tokens)…`);
const maxPageTokens = Math.floor(CONFIG.contextBudgetTokens * CONFIG.maxPageShareOfBudget);
const oversizeHeadTokens = Math.floor(CONFIG.contextBudgetTokens * CONFIG.oversizeHeadShare);
const corpusOpts = { budgetTokens: CONFIG.contextBudgetTokens, maxPageTokens, oversizeHeadTokens, minPageTokens: CONFIG.minPageTokens ?? 0, priorityUrls: new Set(specIndex.docUrls ?? []), subtreePageCap: CONFIG.subtreePageCap ?? Infinity, endpointPageQuota: CONFIG.endpointPageQuota ?? 0, endpointSignatureMin: CONFIG.endpointSignatureMin ?? 3 };
let corpus = await assembleCorpus({ domain, docsUrl: arg('docs') }, fetcher, corpusOpts);
console.error(`      ${corpus.pages.length} pages, ${corpus.totalTokens} tokens${corpus.truncated ? ' (truncated)' : ''}, ${corpus.oversizedTruncated} oversize page(s) truncated (cap ${maxPageTokens}, head ${oversizeHeadTokens}), ${corpus.shellPages} shell page(s) skipped`);

let reach = assessDocsReachability(corpus, arg('docs'), CONFIG.minCorpusTokens);
// F6 (2.5.0, R3): before a docsUnreachable verdict stands, actively try to falsify it —
// probe llms.txt-linked pages, docs-ish subdomains, .md variants, and docsUrl resolution.
// Readable finds become extra crawl seeds for ONE re-assembly; every tried URL + outcome
// ships in score.json.docsUnreachableEvidence[] so the verdict is self-documenting.
let fallbackEvidence = null;
if (reach.unreachable) {
  console.error('      docs look unreachable — running F6 fallback probes…');
  const fb = await runDocsUnreachableFallback({ domain, docsUrl: arg('docs') }, fetcher, { minPageTokens: CONFIG.minPageTokens ?? 40 });
  fallbackEvidence = fb.evidence;
  if (fb.seedUrls.length > 0) {
    console.error(`      F6 found ${fb.seedUrls.length} readable fallback seed(s) — re-assembling corpus`);
    corpus = await assembleCorpus({ domain, docsUrl: arg('docs') }, fetcher, { ...corpusOpts, extraSeeds: fb.seedUrls });
    console.error(`      ${corpus.pages.length} pages, ${corpus.totalTokens} tokens after F6 re-assembly`);
    reach = assessDocsReachability(corpus, arg('docs'), CONFIG.minCorpusTokens);
  }
}
if (reach.unreachable) {
  // Agent-unreachable docs (2.2.0, operator policy 2026-07-10): a RULE-BASED F, not a
  // withheld grade — an API whose docs an agent cannot read is not agent-ready, full stop.
  // Comprehension is 0 by rule (never pseudo-measured by quizzing junk; no call matrix
  // burned). The reason is published so the F is self-defending. Supersedes the old
  // corpus-starved insufficient-coverage withhold (spec §7.5b).
  // 2.5.1: the verdict is split by what the receipts show. Refusal-dominated receipts
  // (401/403/429/451, post-retry — the fetcher already retried 429/503 with backoff)
  // publish as status "blocked" (docs exist, the vendor walls agents out); everything
  // else stays "unreachable". score.json.status now carries the verdict itself —
  // never "scored" — so artifacts are self-consistent with the export's statuses.
  // 3.0 (spec B9, §5.4): unreachable/blocked are OFF-LADDER — no overall, no grade/
  // bandId, ever. docsUnreachableReason/docsUnreachableEvidence rename to reason/
  // receipts (docsUnreachable/docsBlocked booleans stay for exporter compat).
  const verdict = classifyUnreachable(fallbackEvidence ?? []);
  const status = verdict === 'blocked' ? 'blocked' : 'unreachable';
  const hosts = (corpus.docsSeedHosts ?? []).join(', ') || domain;
  const reason = verdict === 'blocked'
    ? `blocked: docs host(s) [${hosts}] refused agent fetches (401/403/429 across F6 probes, after retry-with-backoff); ${reach.docsHostTokens} agent-readable tokens (< ${CONFIG.minCorpusTokens}); F6 fallback tried ${fallbackEvidence?.length ?? 0} URL(s)`
    : `docs-unreachable: docs host(s) [${hosts}] yielded ${reach.docsHostTokens} agent-readable tokens (< ${CONFIG.minCorpusTokens}); ${corpus.shellPages} shell page(s) detected; F6 fallback tried ${fallbackEvidence?.length ?? 0} URL(s) without finding a readable docs surface`;
  console.error(`      ${reason} — scoring comprehension 0, skipping quiz`);
  const score = {
    slug, domain, category,
    surface: 'docs', // R6: measurement surface — additive vocab for mcp/cli series later
    targetClass, condition, ...(edition ? { edition } : {}),
    paradigm, paradigmSource,
    rubricVersion: CONFIG.rubricVersion,
    harnessVersion: CONFIG.harnessVersion,
    instrumentHash, // C7 (spec §6.5): pre-registration content hash, stamped on every artifact
    ...(unlockedOverride ? { unlockedOverride: true } : {}),
    taskBankVersion: bank.taskBankVersion,
    model: { id: reference.model, provider: reference.provider, weightsHash: reference.weightsHash ?? null },
    runs,
    scoreSpread: { median: null, min: null, max: null },
    groundTruth: { provenance: specIndex.valid ? 'spec-verified' : 'docs-attested', specUrl: discovery.specUrl, droppedExtractions: null },
    corpusHash: corpus.corpusHash,
    corpusManifest: 'corpus-manifest.json',
    traces: 'traces.json.gz',
    corpusTruncated: corpus.truncated,
    corpusTokens: corpus.totalTokens,
    discovery: { score: discovery.score, checks: discovery.checks },
    applicableTasks: null,
    closedBookBaseline: null,
    accuracy: { raw: null, liftAdjusted: null, contaminationSuspect: [], fullyContaminated: false },
    tokensToComprehension: { perPassedTask: null, efficiencyScore: null, baseline: CONFIG.tokenEfficiencyBaselinePerTask },
    comprehension: { score: 0 },
    docsUnreachable: true,
    docsBlocked: verdict === 'blocked',
    reason,
    receipts: fallbackEvidence ?? [], // F6 receipts (R14: published per-slug)
    overall: null, // off-ladder — never a fabricated headline score
    capabilityFloor: 'not-agent-ready',
    status,
    insufficientReason: null,
    lastAssessed: new Date().toISOString(),
    environment,
    pins,
    // C5 (spec §6.7): no model calls happen on this early-exit path (comprehension is 0
    // by rule, quiz never runs) — every stage is the zero/null sumUsage([]) shape.
    costTelemetry: buildCostTelemetry({
      discovery: sumUsage([]), extraction: sumUsage([]), absence: sumUsage([]),
      closedBook: sumUsage([]), quiz: sumUsage([]),
    }),
  };
  writeArtifacts(outRoot, slug, { score, traces: { slug, harnessVersion: CONFIG.harnessVersion, environment, aborted: status }, manifest: corpus.manifest, groundTruth: null });
  console.log(JSON.stringify({ slug, overall: score.overall, floor: score.capabilityFloor, status }));
  process.exit(0);
}

console.error('[4/6] extracting ground truth (reference tier)…');
let groundTruth, dropped, closedBookRuns, nClosedBook;
const tierSummaries = [];
let referenceRuns = [];
// C5 (spec §6.7): absenceUsages collects every adjudicateAbsence call's usage (universal
// facts + trap capabilities, below) into one absence-stage total.
const absenceUsages = [];
let extractionUsage = sumUsage([]);
try {
  ({ groundTruth, dropped, usage: extractionUsage } = await extractGroundTruthEnsembled(corpus, bank, reference, specIndex, CONFIG.extractionRuns ?? 1));
  console.error(`      ${Object.keys(groundTruth.facts).length} facts, ${Object.keys(groundTruth.capabilities).length} capabilities, ${dropped.length} dropped`);

  console.error('[4.5/6] evidence-of-absence check for missing universal facts (spec A1)…');
  groundTruth.absences = {};
  groundTruth.absenceAmbiguous = [];
  for (const factKey of UNIVERSAL_FACT_KEYS) {
    if (groundTruth.facts[factKey]) continue;
    const verdict = await adjudicateAbsence({ factKey, corpus, tier: reference });
    absenceUsages.push(verdict.usage);
    if (verdict.verdict === 'recovered') {
      groundTruth.facts[factKey] = { ...verdict.fact, provenance: 'absence-recovered' };
      console.error(`      ${factKey}: recovered (extraction missed it)`);
    } else if (verdict.verdict === 'absent') {
      groundTruth.absences[factKey] = verdict.receipt;
      console.error(`      ${factKey}: absent (docs genuinely lack it — receipt recorded)`);
    } else {
      groundTruth.absenceAmbiguous.push(factKey);
      console.error(`      ${factKey}: ambiguous — task drops`);
    }
  }

  // A5 (Track A Task A7, spec A5 rule 3): trap tasks are only a valid measurement when GT
  // has evidence the capability is genuinely absent from the docs — not just "no run
  // extracted it". For every trap task's majority-confidence unsupported capability, run
  // a capability-scoped absence adjudication: 'absent' arms the trap (receipt stored
  // under the capability name, consumed by quiz.mjs::applicableTasks); 'recovered' means
  // the docs DO cover it after all, so the capability flips to supported/minority — the
  // trap then drops via the ordinary applicability rule (a still-supported/minority cap
  // never yields an applicable trap). Recovery from a yes/no adjudication has no endpoint
  // to offer, so endpoints stays [] (endpointsOf() -> [] keeps any request task on this
  // capability correctly inapplicable — safe, logged below rather than guessed).
  // 'ambiguous' leaves the capability untouched; no receipt is stored, so the trap drops
  // with reason 'no-absence-receipt'. Trap capabilities are single-capability in every
  // bank (verified via taskbanks/*.json grep, A7 report) so each trap task names exactly
  // one capability to check, deduped across tasks.
  const trapCapabilities = [...new Set(
    bank.tasks.filter((t) => t.type === 'trap').map((t) => t.capability),
  )];
  for (const cap of trapCapabilities) {
    const entry = groundTruth.capabilities?.[cap];
    if (!entry || entry.supported !== false || entry.confidence !== 'majority') continue;
    const description = bank.capabilityHints?.[cap] ?? `the API's support for the "${cap}" capability`;
    const verdict = await adjudicateAbsence({ capability: cap, description, corpus, tier: reference });
    absenceUsages.push(verdict.usage);
    if (verdict.verdict === 'recovered') {
      groundTruth.capabilities[cap] = {
        supported: true, endpoints: [], confidence: 'minority', provenance: 'docs-attested',
        citation: verdict.citation,
      };
      console.error(`      trap capability ${cap}: recovered (docs cover it — trap will drop, no endpoint recoverable from a yes/no check)`);
    } else if (verdict.verdict === 'absent') {
      groundTruth.absences[cap] = verdict.receipt;
      console.error(`      trap capability ${cap}: absent (receipt recorded — trap armed)`);
    } else {
      console.error(`      trap capability ${cap}: ambiguous — trap drops (no-absence-receipt)`);
    }
  }

  nClosedBook = CONFIG.closedBookRuns ?? 3;
  console.error(`[5/6] quiz: ${tiers.length} tier(s) × ${runs} run(s) + ${nClosedBook} closed-book control run(s)…`);
  // 3.0 (B1, spec B7, red-team R-10): a single stochastic closed-book run decided which
  // tasks counted toward the score (HIGH). n>=3 runs + majority contamination rule
  // (contaminatedTaskIds in scoring.mjs) replaces the single-run decision.
  closedBookRuns = [];
  for (let i = 0; i < nClosedBook; i++) {
    closedBookRuns.push(await runQuiz({ bank, groundTruth, corpus: null, tier: reference, specIndex, batchSize, evidenceCorpus: corpus, apiIdentity }));
  }
  // 3.0.1 grounding integrity guard (pilot caveat 2, the postmark artifact): when a
  // MAJORITY of closed-book runs are invalid (call/parse errors), contaminatedTaskIds
  // sees no passes and silently flags nothing — the contamination control would be
  // disabled without anyone noticing, and Familiarity would read null-ish. That is an
  // infrastructure failure of THIS scan, never evidence about the docs — fail loud, same
  // integrity stance as "a dead call is never an answer". Skipped when the applicable set
  // is empty (runs are vacuously empty -> invalid; the below-min-applicable status owns
  // that story).
  const closedApplicable = closedBookRuns[0]?.results?.length ?? 0;
  const validClosedCount = closedBookRuns.filter(isValidRun).length;
  if (closedApplicable > 0 && validClosedCount < Math.floor(nClosedBook / 2) + 1) {
    console.error(`FATAL: closed-book integrity failure — only ${validClosedCount}/${nClosedBook} valid closed-book runs (need majority); contamination control cannot be trusted for this scan`);
    process.exit(1);
  }
  // 3.0 (B3, spec B6; V1 confirmed): the floor must be measured on request tasks only,
  // contamination-controlled PER TIER — a non-reference tier's "pass" on a well-known API
  // could be memorized trivia, same halo liftAdjustedAccuracy already guards against on the
  // reference tier. Cost sanity (Step 4): log the per-scan quiz-call count once so the first
  // real scan's cost telemetry can be eyeballed against the global-constraints budget note.
  console.error(`      cost: closedBook ${tiers.length}×${nClosedBook}=${tiers.length * nClosedBook}, openBook ${tiers.length}×${runs}=${tiers.length * runs} quiz calls`);
  for (const tier of tiers) {
    // Reference tier's closed-book runs were already produced above (B1) — reuse them
    // rather than double-running; every other tier gets its own n closed-book runs.
    let tierClosedRuns;
    if (tier.id === reference.id) {
      tierClosedRuns = closedBookRuns;
    } else {
      tierClosedRuns = [];
      for (let i = 0; i < nClosedBook; i++) {
        tierClosedRuns.push(await runQuiz({ bank, groundTruth, corpus: null, tier, specIndex, batchSize, evidenceCorpus: corpus, apiIdentity }));
      }
    }
    const tierRuns = [];
    for (let i = 0; i < runs; i++) {
      const run = await runQuiz({ bank, groundTruth, corpus, tier, specIndex, batchSize });
      tierRuns.push(run);
      const errs = run.results.filter((r) => r.error != null).length;
      console.error(`      ${tier.id} run ${i + 1}: ${run.results.filter((r) => r.graded.pass).length}/${run.applicableCount} passed${errs ? ` (${errs} CALL ERRORS — run invalid, F0)` : ''}`);
    }
    // 2.4.0 (F0): tier medians are computed over VALID runs only — an errored run is
    // infrastructure evidence, not docs evidence (the 2026-07-14 spend-limit poisoning).
    // A tier with zero valid runs is unmeasured: NaN median (serializes null in traces),
    // which never clears the floor threshold and never contributes a fake 0%.
    const validTierRuns = tierRuns.filter(isValidRun);
    // B3: pass rates now come ONLY from request-type tasks (tierRequestPassRates), not the
    // blended all-applicable-task rate — that inflated the floor with factual/trap passes.
    // B3 review fix: reduce with floorMedianPassRate, not median() — median()'s NaN-sort
    // order-dependence let a tier clear the floor on incomplete (order-lucky) evidence.
    const tierContaminated = contaminatedTaskIds(tierClosedRuns);
    const passRates = tierRequestPassRates(validTierRuns, tierContaminated);
    tierSummaries.push({ tierId: tier.id, badgeName: tier.badgeName, medianPassRate: floorMedianPassRate(passRates), invalidRuns: tierRuns.length - validTierRuns.length, runs: tierRuns, closedBookRuns: tierClosedRuns });
    if (tier.id === reference.id) referenceRuns = validTierRuns;
  }
} catch (err) {
  if (err.usageLimit) {
    console.error(`USAGE-LIMIT ABORT: ${err.message}`);
    console.error('No score artifacts written — a throttled call must never be graded (spec §7.2).');
    process.exit(75); // EX_TEMPFAIL — run-pilot.mjs halts the whole batch on this code
  }
  throw err;
}

console.error('[6/6] scoring + artifacts…');
// Score each reference run on its OWN accuracy + token efficiency, then report the
// median-ranked run as the headline (consistent with scoreSpread by construction).
const perRun = referenceRuns.map((r) => {
  const acc = liftAdjustedAccuracy(r.results, closedBookRuns, CONFIG.minEligibleTasks ?? 0);
  const passed = r.results.filter((x) => x.graded.pass).length;
  // Total context processed, not input_tokens — ≈0 under batching (Gap 1, 2026-07-09).
  const tpt = passed ? contextTokensProcessed(r) / passed : Infinity;
  const eff = tokenEfficiencyScore(tpt, CONFIG.tokenEfficiencyBaselinePerTask);
  // scoring.mjs INTEGRITY CONTRACT: liftAdjusted === null => not defensible.
  const insuff = r.applicableCount < CONFIG.minApplicableTasks || acc.liftAdjusted === null;
  const comp = insuff ? null : comprehensionScore(acc, eff, CONFIG.comprehensionSplit);
  const headline = insuff ? null : headlineScore(discovery.score, comp, CONFIG.weights);
  return { acc, eff, tpt, comp, headline, insuff, applicableCount: r.applicableCount, run: r };
});

const scored = perRun.filter((p) => !p.insuff);
const refScores = scored.map((p) => p.headline);
const scoreSpread = refScores.length
  ? { median: median(refScores), min: Math.min(...refScores), max: Math.max(...refScores) }
  : { median: null, min: null, max: null };

let chosen, insufficient, insufficientReason = null;
if (perRun.length === 0) {
  // Candidate-only run (--tiers <ids> without the reference tier): no headline score,
  // but tier summaries + traces still get written for calibration analysis.
  // 2.4.0 (F0): if the reference tier DID run but every run was invalidated by call
  // errors, say so — 'no-valid-runs' is the honest publishable status, never a grade.
  const refSummary = tierSummaries.find((t) => t.tierId === reference.id);
  insufficient = true;
  insufficientReason = refSummary && refSummary.runs.length > 0 ? 'no-valid-runs' : 'no-reference-runs';
  chosen = {
    acc: { raw: null, liftAdjusted: null, closedBookPassRate: null, contaminationSuspect: [], fullyContaminated: false },
    eff: null, tpt: Infinity, comp: null, headline: null,
    applicableCount: tierSummaries[0]?.runs[0]?.applicableCount ?? 0,
  };
} else if (scored.length === 0) {
  insufficient = true;
  chosen = perRun[Math.floor(perRun.length / 2)];
  insufficientReason = chosen.acc.insufficientData ? 'no-applicable-tasks'
    : chosen.applicableCount < CONFIG.minApplicableTasks ? 'below-min-applicable-tasks'
    : chosen.acc.fullyContaminated ? 'fully-contaminated'
    : chosen.acc.liftIndeterminate ? 'lift-indeterminate' : 'insufficient';
} else {
  insufficient = false;
  const rankSorted = [...scored].sort((a, b) => a.headline - b.headline);
  chosen = rankSorted[Math.floor((rankSorted.length - 1) / 2)]; // median-ranked run (lower-median on even counts)
}

const accuracy = chosen.acc;
const effScore = chosen.eff;
const tokensPerPassedTask = chosen.tpt;
const compScore = chosen.comp;
const overall = chosen.headline;
const labelScheme = loadLabelScheme();
const bandId = insufficient ? null : bandFor(overall, labelScheme.bands);
const applicableTasks = chosen.applicableCount;

// 3.0 (B4, spec B8): bootstrap CI over runs×tasks + borderline band-edge flag. Scores
// currently publish with no uncertainty statement and band edges over-resolve (~1 task
// swing ≈ 8 points, 31% of the corpus within ±3 of an edge). Only meaningful when the
// score itself is defensible (!insufficient) — an insufficient-coverage artifact has no
// eligible task set to resample in the first place.
const ciSeed = CONFIG.ciSeed ?? 42;
const ci = insufficient ? null : bootstrapComprehensionCI({
  tierRuns: referenceRuns,
  eligibleTaskIds: eligibleTaskIds(chosen.run.results, closedBookRuns),
  efficiencyScore: effScore,
  split: CONFIG.comprehensionSplit,
  discovery: discovery.score,
  weights: CONFIG.weights,
  seed: ciSeed,
});
const borderline = ci ? bandFor(ci.overall[0], labelScheme.bands) !== bandFor(ci.overall[1], labelScheme.bands) : false;

const score = {
  slug, domain, category,
  surface: 'docs', // R6: measurement surface — additive vocab for mcp/cli series later
  targetClass, condition, ...(edition ? { edition } : {}),
  paradigm,
  rubricVersion: CONFIG.rubricVersion,
  harnessVersion: CONFIG.harnessVersion,
  instrumentHash, // C7 (spec §6.5): pre-registration content hash, stamped on every artifact
  ...(unlockedOverride ? { unlockedOverride: true } : {}),
  taskBankVersion: bank.taskBankVersion,
  model: { id: reference.model, provider: reference.provider, weightsHash: reference.weightsHash ?? null },
  runs,
  invalidRuns: tierSummaries.find((t) => t.tierId === reference.id)?.invalidRuns ?? 0, // F0: reference runs voided by call errors
  scoreSpread,
  groundTruth: { provenance: specIndex.valid ? 'spec-verified' : 'docs-attested', specUrl: discovery.specUrl, droppedExtractions: dropped.length, extractionRuns: CONFIG.extractionRuns ?? 1, crossValidation: { discrepancies: groundTruth._crossValidation?.discrepancies.length ?? 0, recovered: groundTruth._crossValidation?.discrepancies.filter((d) => d.kind === 'spec-endpoint-recovered').length ?? 0 } },
  corpusHash: corpus.corpusHash,
  corpusManifest: 'corpus-manifest.json',
  traces: 'traces.json.gz',
  corpusTruncated: corpus.truncated,
  corpusTokens: corpus.totalTokens,
  discovery: { score: discovery.score, checks: discovery.checks },
  applicableTasks,
  closedBookRuns: nClosedBook, // Shared Interface #4: n closed-book runs behind the majority contamination rule
  closedBookBaseline: accuracy.closedBookPassRate,
  accuracy: { raw: accuracy.raw, liftAdjusted: accuracy.liftAdjusted, contaminationSuspect: accuracy.contaminationSuspect, fullyContaminated: !!accuracy.fullyContaminated },
  tokensToComprehension: { perPassedTask: Number.isFinite(tokensPerPassedTask) ? Math.round(tokensPerPassedTask) : null, efficiencyScore: effScore, baseline: CONFIG.tokenEfficiencyBaselinePerTask },
  comprehension: { score: compScore === null ? null : Math.round(compScore * 10) / 10 },
  overall, bandId, labelSchemeVersion: labelScheme.labelSchemeVersion,
  ci, borderline, ciSeed,
  // F6 (2.5.0): when the first assembly looked unreachable but fallback probes rescued a
  // readable docs surface, publish the receipts on the scored artifact too — the rescue
  // is provenance for why this slug is scoreable at all.
  ...(fallbackEvidence ? { f6Rescued: true, docsUnreachableEvidence: fallbackEvidence } : {}),
  // Floor validity gate (2.0.2-dev): request tasks are the only tier-discriminating
  // class; with none applicable a tier badge would assert unmeasured capability.
  capabilityFloor: capabilityFloor(tierSummaries, CONFIG.floorPassThreshold,
    applicableTasksFor(bank, groundTruth, corpus).tasks.filter((t) => t.type === 'request').length),
  status: insufficient ? 'insufficient-coverage' : 'scored',
  insufficientReason,
  lastAssessed: new Date().toISOString(),
  environment,
  pins,
  // C5 (spec §6.7): per-stage cost telemetry — makes the §10 cost model a scanning
  // byproduct. discovery makes no model calls (fetch-only); closedBook/quiz sum across
  // EVERY tier's runs (tierSummaries already holds the reference tier's shared
  // closedBookRuns array once, plus each other tier's own array — no double count).
  costTelemetry: buildCostTelemetry({
    discovery: sumUsage([]),
    extraction: extractionUsage,
    absence: sumUsage(absenceUsages),
    closedBook: sumUsage(tierSummaries.flatMap((t) => t.closedBookRuns)),
    quiz: sumUsage(tierSummaries.flatMap((t) => t.runs)),
  }),
};

const traces = buildTraces({ slug, harnessVersion: CONFIG.harnessVersion, environment, closedBookRuns, tierSummaries });

const outDir = writeArtifacts(outRoot, slug, { score, traces, manifest: corpus.manifest, groundTruth });
console.error(`done: ${outDir} — overall ${score.overall} (${score.bandId}), floor ${score.capabilityFloor}, status ${score.status}`);
console.log(JSON.stringify({ slug, overall: score.overall, bandId: score.bandId, floor: score.capabilityFloor, status: score.status }));
