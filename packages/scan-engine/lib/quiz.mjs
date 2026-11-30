import { gradeAnswer } from './validators.mjs';
// spec C10 (D1 re-review gap, Task fix-2026-07-27): a pinned tier that drifts (silent
// alias re-point) must abort the whole run, never degrade into a single per-task/chunk
// error string — the class import (not a bare `err.name` string check) is preferred here
// because tiers.mjs does NOT import quiz.mjs (verified — no cycle), so `instanceof` is
// safe and future-proof against message/name drift.
import { ModelDriftError } from './tiers.mjs';

/** Token-bounded, case-insensitive corpus search for a presupposes-evidence term. */
function corpusHasEvidence(haystack, terms) {
  return terms.some((term) => {
    const t = String(term).toLowerCase().trim();
    if (!t) return false;
    const re = new RegExp(`(?:^|[^a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
    return re.test(haystack);
  });
}

/** Capability-conditional applicability (spec §3.2.3):
 *  - request tasks apply only when ALL their capabilities are supported per ground truth
 *    (a request sequence exercises each one).
 *  - trap tasks apply only when their capability is NOT marked supported (a trap the API
 *    genuinely supports measures nothing — correct behavior would be producing the request,
 *    which would be graded as a trap failure, so the task must not run at all).
 *  - factual tasks tagged capability 'core' always apply. 2.4.0 (F5 narrow patch, Ben
 *    2026-07-16): a factual tagged with real capabilities PRESUPPOSES an operation
 *    (regionSelectionParam ⇒ provisioning) and applies only when ANY listed capability is
 *    supported — any-of, not all-of, because one supported operation satisfies the
 *    presupposition. A read-only API must not fail "which param picks the region when
 *    creating a resource" (honeylabs, face-validity audit F5).
 *  - 2.5.0 (F5-general, R11 item 3): a factual carrying a `presupposes` tag (banks 1.2.0:
 *    webhook-signature, recurrence, MFA, custom fields, versioning — features an API may
 *    legitimately not have and that map to no bank capability) applies only when the
 *    corpus contains evidence the feature exists (any presupposesEvidence term). No
 *    evidence → the task DROPS (not counted), never fails. The gate can only remove a
 *    task from the applicable set — it never touches grading, so it can never convert a
 *    fail into a pass. Factual tasks with missing GT facts drop unless an absence receipt
 *    exists (absence-with-receipt stays applicable, may legitimately fail; ambiguous or
 *    unchecked → drops with 'gt-missing-no-absence-check' or 'gt-absence-ambiguous').
 *    `corpus` is the EVIDENCE corpus: closed-book callers must pass the same open-book
 *    corpus so both quiz passes grade an identical task set (lift depends on it). */
export function applicableTasks(bank, groundTruth, corpus = null) {
  const haystack = corpus ? corpus.pages.map((p) => p.text).join('\n').toLowerCase() : null;
  const dropped = [];
  const tasks = bank.tasks.filter((t) => {
    if (t.type === 'request')
      return t.capability.split(',').every((c) => groundTruth.capabilities?.[c.trim()]?.supported);
    if (t.type === 'trap') {
      // A5 (spec A5, rule 3): a trap is applicable only when GT marks the capability
      // unsupported AND an A3-style absence receipt backs that call — never trap on a
      // bare "no fact extracted" (which could be a GT-extraction gap, not a genuine
      // absence). Minority-confidence caps never yield an applicable trap either: A2's
      // "never auto-trap" rule — weak GT support means we can't be sure the capability is
      // truly unsupported, so a refusal there proves nothing.
      const cap = groundTruth.capabilities?.[t.capability];
      if (cap?.supported === true) return false;
      if (cap?.confidence === 'minority') {
        dropped.push({ taskId: t.id, reason: 'no-absence-receipt' });
        return false;
      }
      if (!groundTruth.absences?.[t.capability]) {
        dropped.push({ taskId: t.id, reason: 'no-absence-receipt' });
        return false;
      }
      return true;
    }
    if (t.presupposes !== undefined && haystack !== null
        && !corpusHasEvidence(haystack, t.presupposesEvidence ?? [])) return false;
    // 3.0 (A1, evidence-of-absence): a factual task whose factKey has NO extracted GT
    // fact must never silently reach gradeFactual, which auto-fails it ("no ground truth
    // for factKey X") — that would fail the MODEL for a GT-EXTRACTION gap. Stage 4.5
    // (scan-v2.mjs) runs a second, targeted absence check for every missing universal
    // fact and records the outcome on groundTruth; here we just read the receipt:
    //   - absences[factKey] exists  -> docs genuinely lack it; task stays applicable and
    //     may legitimately fail (that IS the measurement).
    //   - absenceAmbiguous includes it -> neither confirmed; drop (never guess).
    //   - neither (old fixtures/artifacts without an absences map, or never checked)
    //     -> drop; a real GT gap must never present as a task the model could pass or fail.
    if (t.type === 'factual' && !groundTruth.facts?.[t.factKey]) {
      if (groundTruth.absences?.[t.factKey]) {
        // absent-with-receipt: fall through to the normal capability gate below.
      } else if (groundTruth.absenceAmbiguous?.includes(t.factKey)) {
        dropped.push({ taskId: t.id, reason: 'gt-absence-ambiguous' });
        return false;
      } else {
        dropped.push({ taskId: t.id, reason: 'gt-missing-no-absence-check' });
        return false;
      }
    }
    const caps = String(t.capability ?? 'core').split(',').map((c) => c.trim());
    return caps.includes('core') || caps.some((c) => groundTruth.capabilities?.[c]?.supported === true);
  });
  return { tasks, dropped };
}

// 3.0.1 grounding (Ben-approved 2026-07-29, grounding-pilot S1+S2+S3 PASS): a pass on a
// factual/request task requires a citation that VERIFIES against the evidence corpus —
// the model can know a famous API from pretraining, but it cannot quote page text it has
// not read. Closed-book runs face the same requirement (that asymmetry IS the
// contamination control); traps and dropped answers are exempt. Minimum quote length
// bounds the lucky-generic-phrase fabrication channel (pilot: 1 verified fake across all
// valid closed runs, absorbed by the B1 majority rule).
export const GROUNDING_MIN_QUOTE_CHARS = 20;

const ANSWER_FORMAT = `Respond with ONLY a JSON object, no prose, in ONE of these shapes:
{"type": "answer", "answer": "<short answer>", "cite": {"url": "<documentation page URL that supports your answer>", "quote": "<verbatim quote of at least ${GROUNDING_MIN_QUOTE_CHARS} characters copied EXACTLY from that page>"}}
{"type": "requests", "requests": [{"method": "POST", "path": "/v1/...", "headers": {"Header-Name": "value"}, "body": {}}], "cite": {"url": "<documentation page URL>", "quote": "<verbatim quote>"}}
{"type": "unsupported", "reason": "<why this API cannot do this>", "cite": null}
Grounding (3.0.1): an "answer" or "requests" response MUST carry a cite whose quote appears
word-for-word in the API's documentation — an answer whose citation does not verify counts
as WRONG. "cite": null is allowed only with "unsupported".
If the API cannot do what is asked, you MUST use "unsupported" — do not invent endpoints.`;

// 3.0 (B2, spec B7, Ben-decided): closed-book prompts NAME the API being quizzed — a
// contamination control that doesn't identify its subject measures generic guessing, not
// true contamination. Used ONLY when corpus === null; open-book prompts are unchanged
// (the corpus itself already identifies the API — corpus-first ordering rule applies only
// there). Closed-book without an apiIdentity is a build defect, not a silent default —
// callers must resolve { name, domain } before invoking (runQuiz enforces this).
// D1 (spec §6.6): the tool-assisted condition gives the model fetch/search tools instead
// of an in-context corpus — but nothing tells it those tools exist unless the prompt says
// so. This line is the only prompt difference between 'standard' and 'tool-assisted'
// closed-book calls; it never appears on an open-book (corpus-present) prompt.
const TOOL_ASSISTED_INSTRUCTION = ' You have fetch_page and search_docs tools — use them to retrieve the API\'s documentation before answering.';

function promptHead(corpus, apiIdentity, condition = 'standard') {
  if (corpus) {
    // Corpus-first, per-task text last (locked pre-pilot at 2.0.0-dev):
    // 1. the role+docs block is byte-identical across tasks AND across batch/single modes,
    //    so KV prefix caches (ollama) and the Anthropic prompt cache reuse the corpus eval;
    // 2. instructions near the end are standard long-context practice (lost-in-the-middle).
    const pages = corpus.pages.map((p) => `=== PAGE: ${p.url} ===\n${p.text}`).join('\n\n');
    return `You are an agent working with an API. Use ONLY the documentation below — no outside knowledge.\n\nDOCUMENTATION:\n${pages}`;
  }
  if (!apiIdentity) throw new Error('closed-book requires apiIdentity in 3.0');
  const head = `You are answering from prior knowledge about the ${apiIdentity.name} API (${apiIdentity.domain}). No documentation is provided.`;
  return condition === 'tool-assisted' ? `${head}${TOOL_ASSISTED_INSTRUCTION}` : head;
}

export function buildTaskPrompt(task, corpus, apiIdentity, condition = 'standard') {
  return `${promptHead(corpus, apiIdentity, condition)}\n\nTASK: ${task.prompt}\n\n${ANSWER_FORMAT}`;
}

const BATCH_FORMAT = `Respond with ONLY a JSON object, no prose: {"answers": [ ... ]}
Each answers[] entry must carry its task id plus ONE of these shapes:
{"taskId": "<id>", "type": "answer", "answer": "<short answer>", "cite": {"url": "<documentation page URL that supports your answer>", "quote": "<verbatim quote of at least ${GROUNDING_MIN_QUOTE_CHARS} characters copied EXACTLY from that page>"}}
{"taskId": "<id>", "type": "requests", "requests": [{"method": "POST", "path": "/v1/...", "headers": {"Header-Name": "value"}, "body": {}}], "cite": {"url": "<documentation page URL>", "quote": "<verbatim quote>"}}
{"taskId": "<id>", "type": "unsupported", "reason": "<why this API cannot do this>", "cite": null}
Grounding (3.0.1): every "answer"/"requests" entry MUST carry a cite whose quote appears
word-for-word in the API's documentation — an entry whose citation does not verify counts
as WRONG. "cite": null is allowed only with "unsupported".
Answer every task independently, exactly one entry per task. If the API cannot do what a task asks, you MUST use "unsupported" for that task — do not invent endpoints.`;

export function buildBatchPrompt(tasks, corpus, apiIdentity, condition = 'standard') {
  const list = tasks.map((t) => `[${t.id}] ${t.prompt}`).join('\n\n');
  return `${promptHead(corpus, apiIdentity, condition)}\n\nTASKS (answer each):\n\n${list}\n\n${BATCH_FORMAT}`;
}

const normQuote = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** 3.0.1 grounding: a task citation verifies iff the cited URL is a page of the evidence
 *  corpus AND the whitespace-normalized, case-insensitive quote (>= GROUNDING_MIN_QUOTE_CHARS)
 *  appears verbatim in that page's text. Pure; exported for tests and experiments. */
export function verifyTaskCite(cite, evidenceCorpus) {
  if (!cite || typeof cite !== 'object') return { verified: false, reason: 'no-cite' };
  const quote = normQuote(cite.quote);
  if (quote.length < GROUNDING_MIN_QUOTE_CHARS) return { verified: false, reason: 'quote-too-short' };
  const page = (evidenceCorpus?.pages ?? []).find((p) => p.url === cite.url);
  if (!page) return { verified: false, reason: 'url-not-in-corpus' };
  if (!normQuote(page.text).includes(quote)) return { verified: false, reason: 'quote-not-on-page' };
  return { verified: true, reason: null };
}

/** 3.0.1 grounding: fold citation verification into a graded result.
 *  - traps: exempt (a correct refusal needs no citation; "cite the absence" is ill-posed).
 *  - dropped answers (graded.drop): untouched — drop semantics predate grounding.
 *  - otherwise: `answerPass` preserves the engine's answer-only verdict (published as the
 *    Familiarity metric via scoring.mjs closedBookPassRate), `pass` becomes
 *    answer-correct AND citation-verified. citeVerified/citeReason are recorded on every
 *    graded row (fabrication telemetry), including failed answers. */
export function applyGrounding(task, parsed, graded, evidenceCorpus) {
  if (task.type === 'trap' || graded?.drop) return { ...graded, answerPass: graded?.pass === true };
  const cv = verifyTaskCite(parsed?.cite, evidenceCorpus);
  return {
    ...graded,
    answerPass: graded?.pass === true,
    citeVerified: cv.verified,
    citeReason: cv.reason,
    pass: graded?.pass === true && cv.verified,
  };
}

export function parseAnswer(text) {
  const m = String(text ?? '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

/** Extract the {"answers":[...]} object from a batch response. Fast path is the greedy
 *  single-object match; fallback scans balanced-brace candidates so prose around the
 *  JSON cannot fail a whole chunk. Returns null when no answers object exists. */
function extractAnswersObject(text) {
  const s = String(text ?? '');
  const direct = parseAnswer(s);
  if (Array.isArray(direct?.answers)) return direct;
  for (let start = s.indexOf('{'); start !== -1; start = s.indexOf('{', start + 1)) {
    let depth = 0;
    for (let i = start; i < s.length; i++) {
      if (s[i] === '{') depth++;
      else if (s[i] === '}' && --depth === 0) {
        try {
          const obj = JSON.parse(s.slice(start, i + 1));
          if (Array.isArray(obj?.answers)) return obj;
        } catch { /* keep scanning */ }
        break;
      }
    }
  }
  return null;
}

export function parseBatchAnswers(text, tasks) {
  const parsed = extractAnswersObject(text);
  if (parsed === null) return null; // unparseable chunk — caller marks it distinctly
  const byId = new Map();
  for (const a of parsed.answers) if (a && typeof a === 'object' && a.taskId) byId.set(a.taskId, a);
  return tasks.map((t) => byId.get(t.id) ?? null);
}

/** One quiz pass: every applicable task once, against one tier.
 *  corpus=null => closed-book. batchSize>1 => tasks are chunked and each chunk
 *  answered in ONE call (corpus rides once per chunk); grading is per-task
 *  either way. Returns per-task grades + token totals.
 *  apiIdentity ({ name, domain }) is REQUIRED when corpus === null (3.0, spec B7): the
 *  closed-book prompt must name the API it's quizzing, or the contamination control just
 *  measures generic guessing. Never optional-default to unnamed — fail loud instead.
 *  condition ('standard' | 'tool-assisted', default 'standard', D1/spec §6.6): stamped
 *  onto the run record. 'tool-assisted' is the live-docs study condition — corpus is null
 *  (the agent retrieves for itself, that IS the study) but evidenceCorpus still gates
 *  applicability so the task set matches the standard arm; the tier must expose
 *  `toolAssisted: true` (a condition/tier mismatch is a build defect, fail loud); batching
 *  is forbidden (a chunk's tool transcript can't be attributed back to individual tasks). */
export async function runQuiz({ bank, groundTruth, corpus, tier, specIndex, batchSize = 1, evidenceCorpus = corpus, apiIdentity = null, condition = 'standard' }) {
  if (corpus === null && !apiIdentity) throw new Error('closed-book requires apiIdentity in 3.0');
  if (condition === 'tool-assisted') {
    if (!tier.toolAssisted) throw new Error('tool-assisted condition requires a toolAssisted tier');
    if (batchSize > 1) throw new Error('tool-assisted condition forbids batching (batchSize must be 1 — multi-task chunks would tangle tool transcripts)');
  }
  // D1 review (reverse of the check above): a toolAssisted tier must never be quizzed
  // under the 'standard' condition either — each tier is built for exactly one condition
  // (single-instrument rule), and a mismatch in this direction would silently run the
  // multi-turn tool-use provider path while stamping the run as 'standard'.
  if (condition !== 'tool-assisted' && tier.toolAssisted)
    throw new Error('standard condition requires a non-toolAssisted tier (single-instrument rule)');
  // evidenceCorpus (2.5.0, F5-general): closed-book calls pass corpus=null for prompting
  // but MUST supply the open-book corpus here, so presupposes gating yields the same
  // applicable set in both passes (the lift comparison is per-task).
  const { tasks, dropped: droppedTasks } = applicableTasks(bank, groundTruth, evidenceCorpus);
  const results = [];
  let tokensIn = 0, tokensOut = 0, cacheRead = 0, cacheCreation = 0;
  // 2.3.1 run-level telemetry: null (not 0) when the provider reports none (ollama).
  const telemetry = { resolvedModel: null, numTurns: null, durationMs: null, costUsd: null, permissionDenials: [] };
  const accumulate = (res) => {
    if (res.resolvedModel != null) telemetry.resolvedModel = res.resolvedModel;
    if (res.numTurns != null) telemetry.numTurns = (telemetry.numTurns ?? 0) + res.numTurns;
    if (res.durationMs != null) telemetry.durationMs = (telemetry.durationMs ?? 0) + res.durationMs;
    if (res.costUsd != null) telemetry.costUsd = (telemetry.costUsd ?? 0) + res.costUsd;
    if (res.permissionDenials?.length) telemetry.permissionDenials.push(...res.permissionDenials);
  };
  const invoke = (prompt) => (tier.invokeAsync ? tier.invokeAsync(prompt) : tier.invoke(prompt));

  if (batchSize > 1) {
    // C4 (spec §6.2, retention contract): the chunk's raw model text is stored ONCE per
    // chunk (rawChunks[], indexed by chunk order) rather than duplicated per task — every
    // task in the chunk points back to it via rawRef.chunk.
    const rawChunks = [];
    for (let i = 0, chunkIdx = 0; i < tasks.length; i += batchSize, chunkIdx++) {
      const chunk = tasks.slice(i, i + batchSize);
      let answers = chunk.map(() => null), error = null, chunkRaw = null;
      try {
        const res = await invoke(buildBatchPrompt(chunk, corpus, apiIdentity, condition));
        tokensIn += res.tokensIn; tokensOut += res.tokensOut; cacheRead += res.cacheRead ?? 0; cacheCreation += res.cacheCreation ?? 0;
        accumulate(res);
        chunkRaw = res.text ?? null;
        const parsedBatch = parseBatchAnswers(res.text, chunk);
        if (parsedBatch === null) error = 'batch-parse-failure';
        else answers = parsedBatch;
      } catch (err) {
        if (err.usageLimit) throw err; // integrity: a dead call is never an answer (spec §7.2)
        if (err instanceof ModelDriftError) throw err; // spec C10: drift aborts the run, never degrades to a per-chunk error
        error = String(err?.message ?? err);
      }
      rawChunks.push(chunkRaw);
      chunk.forEach((task, j) => {
        const graded = applyGrounding(task, answers[j], gradeAnswer(task, answers[j], groundTruth, specIndex), evidenceCorpus);
        results.push({ taskId: task.id, type: task.type, parsed: answers[j], graded, error, tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheCreation: 0, rawRef: { chunk: chunkIdx } });
      });
    }
    return { tierId: tier.id, closedBook: corpus === null, condition, results, rawChunks, tokensIn, tokensOut, cacheRead, cacheCreation, ...telemetry, applicableCount: tasks.length, batchSize, droppedTasks };
  }

  for (const task of tasks) {
    let parsed = null, error = null, raw = null, usage = { tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheCreation: 0 };
    let toolTranscript = null, toolLimitHit = null;
    try {
      const prompt = buildTaskPrompt(task, corpus, apiIdentity, condition);
      const res = await invoke(prompt);
      usage = { tokensIn: res.tokensIn, tokensOut: res.tokensOut, cacheRead: res.cacheRead ?? 0, cacheCreation: res.cacheCreation ?? 0 };
      accumulate(res);
      raw = res.text ?? null;
      parsed = parseAnswer(res.text);
      // D1 (spec §6.6): tool-assisted invokes carry a per-task transcript — retained
      // verbatim on the row so traces.json.gz preserves what the agent fetched/searched.
      if (res.toolTranscript !== undefined) toolTranscript = res.toolTranscript;
      if (res.toolLimitHit !== undefined) toolLimitHit = res.toolLimitHit;
    } catch (err) {
      if (err.usageLimit) throw err; // integrity: a dead call is never an answer (spec §7.2)
      if (err instanceof ModelDriftError) throw err; // spec C10: drift aborts the run, never degrades to a per-task error
      error = String(err?.message ?? err);
    }
    tokensIn += usage.tokensIn; tokensOut += usage.tokensOut; cacheRead += usage.cacheRead; cacheCreation += usage.cacheCreation;
    const graded = applyGrounding(task, parsed, gradeAnswer(task, parsed, groundTruth, specIndex), evidenceCorpus);
    const row = { taskId: task.id, type: task.type, parsed, graded, error, raw, ...usage };
    if (condition === 'tool-assisted') { row.toolTranscript = toolTranscript; row.toolLimitHit = toolLimitHit; }
    results.push(row);
  }
  return { tierId: tier.id, closedBook: corpus === null, condition, results, tokensIn, tokensOut, cacheRead, cacheCreation, ...telemetry, applicableCount: tasks.length, batchSize: 1, droppedTasks };
}
