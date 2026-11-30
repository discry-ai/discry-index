import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// INTEGRITY CONTRACT: callers MUST check `liftAdjusted === null` (set when
// insufficientData or fullyContaminated) and route to the spec's
// `insufficient-coverage` status rather than passing null into comprehensionScore.
// Never publish a fabricated numeric score for an undefendable result.

/** Majority-of-n closed-book contamination rule (spec B7, red-team R-10: a single
 *  stochastic closed-book run decided which tasks counted toward the score — HIGH).
 *  closedRuns is an ARRAY of runQuiz results (each `{ results: [...] }`). A task is
 *  contaminated iff it passed in >= floor(n/2)+1 of the closed-book runs (simple
 *  majority; n=1 reduces to "passed that one run" — 2.5.1 behavior, unchanged).
 *  TRAPS ARE EXEMPT (see liftAdjustedAccuracy doc below) — never counted, never contaminated. */
export function contaminatedTaskIds(closedRuns) {
  const counts = new Map();
  for (const run of closedRuns ?? []) for (const r of run?.results ?? []) {
    if (r.type === 'trap' || !r.graded?.pass) continue;
    counts.set(r.taskId, (counts.get(r.taskId) ?? 0) + 1);
  }
  const need = Math.floor((closedRuns?.length ?? 0) / 2) + 1;
  return new Set([...counts].filter(([, c]) => c >= need).map(([id]) => id));
}

/** Contamination control (spec §3.2.5; procedure locked 2.1.0 per CALIBRATION-REPORT.md §8.3;
 *  majority-of-n closed-book upgrade B1/spec B7, red-team R-10).
 *  Returns numeric accuracy where meaningful, or null + a flag when the result would be
 *  undefined/undefendable, so the caller routes to an explicit status rather than a
 *  fabricated score.
 *  - closedRuns is an ARRAY of runQuiz results (breaking change from a single run —
 *    contamination eligibility now uses the majority set across n runs, not any one
 *    stochastic run; see contaminatedTaskIds).
 *  - Dropped results (graded.drop === true, Track A Task A7) are excluded from
 *    openResults before ALL math — raw, eligible, and applicable counts alike.
 *  - TRAPS ARE EXEMPT from contamination flagging: a closed-book correct refusal is desired
 *    calibrated behavior, not memorization evidence — flagging it penalized exactly what
 *    traps reward (gotcha 16; pilot data: exempt is more test-retest-stable and nearer zero
 *    fame-correlation). closedBookPassRate stays a descriptive all-task baseline, now the
 *    median across closedRuns of each run's all-task pass rate.
 *  - openResults empty        -> raw:null, liftAdjusted:null, insufficientData:true
 *  - every passing task is also closed-book pass (eligible empty) -> liftAdjusted:null,
 *    fullyContaminated:true  (do NOT fall back to raw — that reintroduces the halo)
 *  - eligible < minEligible   -> liftAdjusted:null, liftIndeterminate:true (degeneracy guard:
 *    below ~5 eligible tasks the lift is a coin-flip statistic — Stripe re-probe 2026-07-09) */
export function liftAdjustedAccuracy(openResults, closedRuns, minEligible = 0) {
  openResults = openResults.filter((r) => !r.graded?.drop);
  const closedPass = contaminatedTaskIds(closedRuns);
  // 3.0.1 grounding: closedBookPassRate is the published FAMILIARITY metric — what the
  // model knows about the API without the docs — so it reads the ANSWER-ONLY verdict
  // (graded.answerPass), not the grounded pass (which is ~0 closed-book by construction:
  // no corpus to quote). Pre-grounding artifacts carry no answerPass -> fall back to pass.
  const runPassRate = (run) => {
    const results = run?.results ?? [];
    if (results.length === 0) return null;
    return results.filter((r) => r.graded?.answerPass ?? r.graded?.pass).length / results.length;
  };
  const rates = (closedRuns ?? []).map(runPassRate).filter((r) => r !== null);
  const closedBookPassRate = rates.length ? median(rates) : null;
  if (openResults.length === 0) {
    return { raw: null, liftAdjusted: null, contaminationSuspect: [...closedPass], closedBookPassRate, insufficientData: true };
  }
  const raw = openResults.filter((r) => r.graded.pass).length / openResults.length;
  const eligible = openResults.filter((r) => !closedPass.has(r.taskId));
  if (eligible.length === 0) {
    return { raw, liftAdjusted: null, contaminationSuspect: [...closedPass], closedBookPassRate, fullyContaminated: true };
  }
  if (eligible.length < minEligible) {
    return { raw, liftAdjusted: null, contaminationSuspect: [...closedPass], closedBookPassRate, liftIndeterminate: true };
  }
  const liftAdjusted = eligible.filter((r) => r.graded.pass).length / eligible.length;
  return { raw, liftAdjusted, contaminationSuspect: [...closedPass], closedBookPassRate };
}

/** Run validity (2.4.0, F0 — the 2026-07-14 spend-limit poisoning): a quiz run in which
 *  ANY task row carries a call-level error (usage-limit 429, spawn failure, timeout) is
 *  INVALID — it is evidence about our infrastructure, not about the docs, and grading its
 *  dead tasks 0% published slack as an F with zero real quiz data behind it. Invalid runs
 *  are excluded from tier medians and reference scoring; a tier with no valid runs is
 *  unmeasured (NaN median — never clears a floor threshold, never a 0% data point). */
export function isValidRun(run) {
  return Array.isArray(run?.results) && run.results.length > 0 && run.results.every((r) => r.error == null);
}

/** Map tokens-per-passed-task to 0..100 (log2 scale around the baseline: baseline=50,
 *  each halving +25, each doubling -25). Baseline is the category median when known,
 *  else config tokenEfficiencyBaselinePerTask. */
export function tokenEfficiencyScore(tokensPerPassedTask, baseline) {
  if (tokensPerPassedTask <= 0) return 100;
  const score = 50 - 25 * Math.log2(tokensPerPassedTask / baseline);
  return Math.max(0, Math.min(100, Math.round(score * 10) / 10));
}

export function comprehensionScore(accuracy, efficiencyScore, split) {
  return split.accuracy * (accuracy.liftAdjusted * 100) + split.tokenEfficiency * efficiencyScore;
}

/** Per-tier floor pass rate (3.0, B3, spec B6; V1 confirmed defect): the published
 *  methodology says the capability floor is measured on REQUEST tasks only, but the
 *  pass rate feeding capabilityFloor used to be computed over ALL applicable tasks on
 *  that tier's runs — factual (and trap) passes inflated the floor, so a tier could
 *  clear the badge threshold on trivia alone with zero demonstrated request capability.
 *  This is now the sole rate producer callers must feed capabilityFloor via
 *  tierSummaries[].medianPassRate: request-type results only, contamination-controlled
 *  PER TIER (each tier gets its own closed-book runs, not just the reference tier's —
 *  a non-reference tier's request "pass" could otherwise just be memorized trivia about
 *  a well-known API, same halo liftAdjustedAccuracy already guards against on the
 *  reference tier).
 *  - eligible = results of type 'request', excluding graded.drop and excluding any
 *    taskId in tierContaminated (that tier's own majority-of-n closed-book set, see
 *    contaminatedTaskIds).
 *  - zero eligible request tasks on a run -> NaN for that run (drops are response-
 *    dependent, so eligible counts vary run-to-run even within one tier). Callers MUST
 *    reduce this array with floorMedianPassRate, NOT median() directly — median()'s
 *    (a,b)=>a-b comparator makes NaN's sort position (and thus the result)
 *    order-dependent, so median([0.9, 0.9, NaN]) could return 0.9 OR NaN by chance of
 *    element order (B3 review finding). floorMedianPassRate applies the majority-evidence
 *    rule instead: median of the finite rates when a MAJORITY of runs carry evidence,
 *    else NaN — deterministic regardless of order, and a tier can never clear the floor
 *    on a minority of evidence-bearing runs. */
export function tierRequestPassRates(validTierRuns, tierContaminated) {
  return (validTierRuns ?? []).map((run) => {
    const results = run?.results ?? [];
    const eligible = results.filter(
      (r) => r.type === 'request' && !r.graded?.drop && !tierContaminated.has(r.taskId),
    );
    if (eligible.length === 0) return NaN;
    return eligible.filter((r) => r.graded?.pass).length / eligible.length;
  });
}

/** Weakest tier (ladder MUST be ordered ascending by model capability — caller's
 *  responsibility, built from the ordered config ladder) whose median pass rate
 *  clears the threshold. Validates shape; a non-finite pass rate never clears.
 *  A floor badge asserts "this tier can OPERATE the API" — request tasks are the
 *  only task class that tests that, and (3.0, B3) that is now literally true: callers
 *  MUST feed medianPassRate from tierRequestPassRates (request-type only, per-tier
 *  contamination-controlled), never a rate blended across factual/trap/request. With
 *  zero request tasks applicable (corpus yielded no request-usable capabilities) the
 *  floor is 'indeterminate', never a tier badge (chunk-1 2026-07-09: falsely-generous
 *  "haiku-ready" on an endpoint-free corpus).
 *  requestTasksApplicable null/undefined = unknown (legacy caller): unchanged. */
export function capabilityFloor(tierSummaries, threshold, requestTasksApplicable = null) {
  if (requestTasksApplicable === 0) return 'indeterminate';
  if (!Array.isArray(tierSummaries) || tierSummaries.length === 0) return 'not-agent-ready';
  for (const t of tierSummaries) {
    if (!t || typeof t.badgeName !== 'string' || typeof t.medianPassRate !== 'number') {
      throw new Error(`capabilityFloor: malformed tier summary ${JSON.stringify(t)}`);
    }
    if (Number.isFinite(t.medianPassRate) && t.medianPassRate >= threshold) return t.badgeName;
  }
  return 'not-agent-ready';
}

/** Total context the model processed for a run: fresh input + cache reads + cache
 *  creation. Tokens-to-comprehension measures how much context an agent must process
 *  to operate the API — a property of the docs, not of our cache luck. input_tokens
 *  alone is ≈0 under batched claude -p (the corpus lands in cache_creation on run 1,
 *  cache_read on later runs), which made tpt=0 → efficiencyScore 100 everywhere in
 *  chunk 1 (2026-07-09). This sum is invariant to cache state and run order. */
export function contextTokensProcessed(run) {
  return (run.tokensIn ?? 0) + (run.cacheRead ?? 0) + (run.cacheCreation ?? 0);
}

export function headlineScore(discovery, comprehension, weights) {
  return Math.round((weights.discovery * discovery + weights.comprehension * comprehension) * 10) / 10;
}

/** Five-tier band mapping (3.0, spec §5): tier NAMES live only in
 *  config/label-scheme.json — bandFor returns the rank (`bandId`, e.g. 'T5') never a
 *  name. `bands` MUST be pre-sorted descending by `min` (loadLabelScheme's config is);
 *  the first band whose floor the score clears wins, falling through to the lowest
 *  band if none does (defensive — the config always has a 0-floor band). */
export function bandFor(score, bands) {
  for (const b of bands) if (score >= b.min) return b.bandId;
  return bands.at(-1).bandId;
}

let _labelScheme = null;

/** Reads config/label-scheme.json relative to this package (not cwd) and caches the
 *  parsed object for the life of the process — bands/offLadder are static per run. */
export function loadLabelScheme() {
  if (_labelScheme) return _labelScheme;
  const path = join(dirname(fileURLToPath(import.meta.url)), '..', 'config', 'label-scheme.json');
  _labelScheme = JSON.parse(readFileSync(path, 'utf8'));
  return _labelScheme;
}

/** Set of task ids eligible for comprehension scoring (3.0, B4/spec B8): the SAME
 *  eligibility definition liftAdjustedAccuracy uses (dropped results excluded, then
 *  contaminated task ids excluded via the majority-of-n closed-book rule), extracted
 *  as a standalone helper so bootstrapComprehensionCI and liftAdjustedAccuracy can't
 *  fork on what "eligible" means. */
export function eligibleTaskIds(openResults, closedRuns) {
  const contaminated = contaminatedTaskIds(closedRuns);
  return new Set(
    (openResults ?? [])
      .filter((r) => !r.graded?.drop && !contaminated.has(r.taskId))
      .map((r) => r.taskId),
  );
}

/** Deterministic PRNG (mulberry32) — reproducible bootstrap resamples given the same
 *  seed. Not cryptographic; fine for this purpose (spec B8). */
export function mulberry32(seed) {
  let t = seed >>> 0;
  return function next() {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), t | 1);
    r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

const round4 = (n) => Math.round(n * 10000) / 10000;

/** Bootstrap confidence interval on comprehension + overall (3.0, B4/spec B8): scores
 *  currently publish with no uncertainty statement and band edges over-resolve (~1
 *  task swing ≈ 8 points). Resamples the eligible task set WITH replacement across
 *  `iterations` (default 1000); for each sampled task id, picks a uniformly random
 *  RUN's graded result for that task (only runs that have a — non-dropped — result for
 *  it), so the resample captures both which-tasks-were-asked variance AND run-to-run
 *  quiz-response variance. Accuracy = passes/samples feeds comprehensionScore, then
 *  headlineScore, exactly like the point estimate. Discovery and efficiency are held
 *  FIXED across iterations — their run-variance is second-order next to comprehension
 *  accuracy variance and holding them fixed keeps the resample a single-factor
 *  perturbation (documented per spec B8, not a bug). CI = empirical [alpha/2, 1-alpha/2]
 *  percentiles via sorted-array index (Math.floor(q*(n-1))), matching the rest of the
 *  package's percentile-by-index convention.
 *  - eligibleTaskIds empty (fully contaminated / insufficient) -> no CI, returns null;
 *    the score itself is already insufficient-coverage in that case (caller's job). */
export function bootstrapComprehensionCI({
  tierRuns, eligibleTaskIds: ids, efficiencyScore, split, discovery, weights,
  iterations = 1000, alpha = 0.05, seed = 42,
}) {
  const idList = [...(ids ?? [])];
  if (idList.length === 0) return null;

  // taskId -> [non-dropped graded results across every run that has this task]
  const byTask = new Map(idList.map((id) => [id, []]));
  for (const run of tierRuns ?? []) {
    for (const r of run?.results ?? []) {
      if (r.graded?.drop) continue;
      if (byTask.has(r.taskId)) byTask.get(r.taskId).push(r);
    }
  }

  const rand = mulberry32(seed);
  const compStats = [];
  const overallStats = [];
  for (let iter = 0; iter < iterations; iter++) {
    let passes = 0;
    let samples = 0;
    for (let i = 0; i < idList.length; i++) {
      const sampledId = idList[Math.floor(rand() * idList.length)];
      const candidates = byTask.get(sampledId);
      if (!candidates || candidates.length === 0) continue; // no evidence for this id — skip
      const picked = candidates[Math.floor(rand() * candidates.length)];
      samples++;
      if (picked.graded?.pass) passes++;
    }
    const accuracy = samples > 0 ? passes / samples : 0;
    const comp = comprehensionScore({ liftAdjusted: accuracy }, efficiencyScore, split);
    const overall = headlineScore(discovery, comp, weights);
    compStats.push(comp);
    overallStats.push(overall);
  }

  compStats.sort((a, b) => a - b);
  overallStats.sort((a, b) => a - b);
  const n = iterations;
  const loIdx = Math.floor((alpha / 2) * (n - 1));
  const hiIdx = Math.floor((1 - alpha / 2) * (n - 1));

  return {
    comprehension: [round4(compStats[loIdx]), round4(compStats[hiIdx])],
    overall: [round4(overallStats[loIdx]), round4(overallStats[hiIdx])],
  };
}

export const median = (xs) => {
  if (!xs || xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

// Floor medians must be NaN-aware: a run with zero eligible request tasks (rate NaN)
// carries no floor evidence. Rule: use the median of evidence-bearing runs when a
// MAJORITY of runs (floor(n/2)+1) carry evidence; otherwise NaN (floor indeterminate).
export function floorMedianPassRate(rates) {
  if (!rates || rates.length === 0) return NaN;
  const finite = rates.filter(Number.isFinite);
  const need = Math.floor(rates.length / 2) + 1;
  return finite.length >= need ? median(finite) : NaN;
}
