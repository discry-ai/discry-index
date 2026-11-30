import { matchEndpoint } from './spec.mjs';
import { endpointsOf } from './gt-shape.mjs';
import { sumUsage } from './artifacts.mjs';

export function buildExtractionPrompt(corpus, bank) {
  const factKeys = bank.tasks.filter((t) => t.type === 'factual').map((t) => `- ${t.factKey}: ${t.prompt}`);
  // 2.4.0 (F5): capability-tagged factuals need their capability in the GT map for the
  // applicability check; 'core' is a marker, not a capability, and is never mapped.
  const caps = bank.tasks.flatMap((t) => String(t.capability ?? '').split(',').map((c) => c.trim())).filter((c) => c && c !== 'core');
  const pages = corpus.pages.map((p) => `=== PAGE: ${p.url} ===\n${p.text}`).join('\n\n');

  // Corpus-first, instructions last — same principle as buildTaskPrompt (KV prefix-cache
  // reuse + lost-in-the-middle mitigation), locked pre-pilot at 2.0.0-dev.
  return `You are building a ground-truth answer key from API documentation. Use ONLY the pages below — no outside knowledge.

DOCUMENTATION PAGES:
${pages}

FACTS to extract (key: question):
${factKeys.join('\n')}

CAPABILITIES to map (for each, state whether the docs support it, and if so the HTTP method and templated path, e.g. POST /v1/customers/{id}/refund):
${[...new Set(caps)].map((c) => `- ${c}${bank.capabilityHints?.[c] ? `: ${bank.capabilityHints[c]}` : ''}`).join('\n')}

Rules:
- Every fact and every supported capability MUST include a citation: the page url and a short EXACT quote (copied verbatim, <=120 chars) from that page.
- "accept" is a list of short strings any correct answer would contain.
- If the docs do not cover an item, set it accordingly (fact omitted; capability {"supported": false}).
- A capability may only be marked supported if you can cite the page documenting its HTTP method and path; otherwise mark it {"supported": false}.
- State the EXACT path as documented — never abbreviate or paraphrase it. Use {param} placeholders for path parameters; never include a query string in "path".
- method/path MUST be the CANONICAL single-resource endpoint for the capability — the one the docs present as the standard way to perform it. Bulk, batch, tutorial-specific, or legacy variants belong in "altPaths", never in method/path.
- If the docs document MORE THAN ONE endpoint that accomplishes a capability (e.g. a current API and a legacy API), give the primary/current one in method/path and list each other variant in "altPaths", each with its own citation.
- If the docs EXPLICITLY state an action is impossible or unsupported, mark that capability {"supported": false} — NEVER map it onto a different endpoint that does something related (e.g. a refresh-token endpoint is not access-token revocation).
- For each capability you mark supported, ALSO state whether the docs show a concrete WORKED EXAMPLE request: a real request body with actual field names and values (not just the endpoint signature, a schema table, or an empty "{}"). If yes, set "hasWorkedExample": true and include "workedExampleCitation": {"url": "...", "quote": "..."} — an EXACT quote (copied verbatim, <=120 chars) from the page showing that example, same citation rules as above. If no worked example is shown, omit "hasWorkedExample" or set it to false.
- Output ONLY JSON, no prose, matching:
{"facts": {"<factKey>": {"accept": ["..."], "citation": {"url": "...", "quote": "..."}}}, "capabilities": {"<capability>": {"supported": true, "method": "POST", "path": "/v1/x", "citation": {"url": "...", "quote": "..."}, "altPaths": [{"method": "POST", "path": "/v1/y", "citation": {"url": "...", "quote": "..."}}], "hasWorkedExample": true, "workedExampleCitation": {"url": "...", "quote": "..."}} }}`;
}

/** Collapse all whitespace runs to a single space for tolerant substring comparison. */
const normWs = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** Capability-path hygiene (2.4.0, F2b — honeylabs "/lookup/<ip>?format=json" was
 *  unpassable by construction): strip query strings, normalize <param> placeholders to
 *  {param}. Returns null when the result is still not a usable path template — the
 *  caller drops the entry (an unusable GT path must make tasks inapplicable, never
 *  auto-failed). */
export function sanitizeCapabilityPath(path) {
  const p = String(path ?? '').split('?')[0].replace(/<([^>]+)>/g, '{$1}').trim();
  if (!p.startsWith('/') || /[\s<>]/.test(p)) return null;
  return p;
}

/** Keep only items whose citation quote is a literal substring of the cited page. */
export function verifyCitations(raw, corpus) {
  // Compare on whitespace-normalized text so quotes that wrap across newlines in the
  // page (the model emits them with a single space) still match; stored quote is untouched.
  const pageWsByUrl = new Map(corpus.pages.map((p) => [p.url, normWs(p.text)]));
  const quoteOnPage = (c) => {
    if (!c?.url || !c?.quote) return false;
    const page = pageWsByUrl.get(c.url);
    return page !== undefined && page.includes(normWs(c.quote));
  };
  const dropped = [];
  const groundTruth = { facts: {}, capabilities: {} };

  for (const [key, fact] of Object.entries(raw.facts || {})) {
    if (quoteOnPage(fact.citation)) groundTruth.facts[key] = fact;
    else dropped.push({ kind: 'fact', key, reason: 'citation quote not found on cited page' });
  }
  for (const [key, cap] of Object.entries(raw.capabilities || {})) {
    // Negative claims need no quote. NOTE: false-negative capabilities (docs actually
    // support it but the extractor marked it unsupported) are NOT cross-checked here —
    // known follow-up for the calibration-pilot plan.
    if (cap.supported === false) { groundTruth.capabilities[key] = cap; continue; }
    // A "supported" capability without a concrete method+path cannot be graded against —
    // drop it so dependent request tasks become inapplicable instead of misgraded.
    if (!String(cap.method ?? '').trim() || !String(cap.path ?? '').trim()) {
      dropped.push({ kind: 'capability', key, reason: 'supported capability missing method/path' });
      continue;
    }
    // 2.4.0 (F2b): sanitize the path template (query strings out, <x> -> {x}); an
    // unsalvageable path drops the entry — inapplicable, never unpassable.
    const cleanPath = sanitizeCapabilityPath(cap.path);
    if (cleanPath === null) {
      dropped.push({ kind: 'capability', key, reason: `unusable path template "${cap.path}"` });
      continue;
    }
    if (quoteOnPage(cap.citation)) {
      // 2.2.0: alias variants (current-vs-legacy endpoints) verify individually — a
      // fabricated variant drops alone, never the whole capability.
      const alts = (Array.isArray(cap.altPaths) ? cap.altPaths : []).flatMap((a) => {
        const altPath = sanitizeCapabilityPath(a?.path);
        const ok = String(a?.method ?? '').trim() && altPath !== null && quoteOnPage(a?.citation);
        if (!ok) { dropped.push({ kind: 'capability-alt', key, reason: 'alt path missing/unusable or citation not found' }); return []; }
        return [{ method: a.method, path: altPath }];
      });
      // D6 (spec §7.4): hasWorkedExample is only trusted when the extractor claimed one AND
      // its workedExampleCitation quote verifies on the cited page — same substring
      // mechanism as every other citation here. An uncited/unverifiable claim degrades to
      // false, never trusted at face value (mirrors capability/fact citation handling).
      const hasWorkedExample = cap.hasWorkedExample === true && quoteOnPage(cap.workedExampleCitation);
      // Discry 3.0 (A2): normalize the legacy extractor shape (single method/path +
      // altPaths) into the canonical endpoints[] array engine-side — the extraction
      // PROMPT still asks for the old shape, so this is where the seam lives.
      const entry = { ...cap, endpoints: [{ method: cap.method, path: cleanPath }, ...alts], hasWorkedExample };
      delete entry.method;
      delete entry.path;
      delete entry.altPaths;
      if (!hasWorkedExample) delete entry.workedExampleCitation;
      groundTruth.capabilities[key] = entry;
    } else dropped.push({ kind: 'capability', key, reason: 'citation quote not found on cited page' });
  }
  return { groundTruth, dropped };
}

/** Mutates capabilities in place to add provenance (raw is local & discarded, so mutation is fine). */
export function applySpecProvenance(groundTruth, specIndex) {
  for (const cap of Object.values(groundTruth.capabilities)) {
    if (!cap.supported) continue;
    // A2: stamp spec-verified if ANY member of endpoints[] matches the spec (tolerates
    // both the new endpoints[] shape and legacy method/path fixtures via endpointsOf).
    const matches = specIndex?.valid && endpointsOf(cap).some((e) =>
      matchEndpoint(specIndex, e.method, e.path.replace(/\{[^}]+\}/g, 'x')));
    cap.provenance = matches ? 'spec-verified' : 'docs-attested';
  }
  return groundTruth;
}

/** GT↔specIndex cross-validation at extraction time (3.0 Track A Task A6): recovers the
 *  spec's canonical endpoint form when GT recorded a textually different but equivalent
 *  path (e.g. missing basePath prefix) — kills the endpoint-canonicalization false-fail
 *  class (108 proven cases, 12 slugs). For each supported capability's endpoints[], try
 *  matchEndpoint against the concretized ({param}->x) path; on a match whose canonical
 *  spec path differs textually from the GT member, APPEND the spec's canonical
 *  {method, path} to endpoints[] (deduped, kind 'spec-endpoint-recovered'); on no match,
 *  log only — the endpoint is retained since docs-attested support without a spec entry
 *  is legitimate (kind 'gt-endpoint-not-in-spec'). Invalid specIndex is a no-op. Result is
 *  also stamped onto groundTruth._crossValidation for the score.json GT summary. */
export function crossValidateGroundTruth(groundTruth, specIndex) {
  const result = { discrepancies: [] };
  if (!specIndex?.valid) {
    groundTruth._crossValidation = result;
    return result;
  }
  // matchEndpoint's basePaths handling only STRIPS a prefix already present on the
  // concrete candidate — it never ADDS one. So a GT path recorded relative (no basePath,
  // e.g. "/users/{id}") matches a spec whose server carries the version ("/v2") directly,
  // with matched.path staying relative too. The literal, callable canonical form still
  // needs the basePath prepended — that's what gets appended to endpoints[] below.
  const base = (specIndex.basePaths ?? [])[0];
  for (const [capName, cap] of Object.entries(groundTruth.capabilities ?? {})) {
    if (!cap.supported) continue;
    for (const ep of endpointsOf(cap)) {
      const concretePath = ep.path.replace(/\{[^}]+\}/g, 'x');
      const matched = matchEndpoint(specIndex, ep.method, concretePath);
      if (!matched) {
        result.discrepancies.push({ capability: capName, endpoint: { method: ep.method, path: ep.path }, kind: 'gt-endpoint-not-in-spec' });
        continue;
      }
      const canonicalPath = base && !matched.path.startsWith(base) ? base + matched.path : matched.path;
      if (canonicalPath !== ep.path) {
        const canonical = { method: matched.method, path: canonicalPath };
        const key = `${canonical.method.toUpperCase()} ${canonical.path}`;
        const already = new Set(endpointsOf(cap).map((e) => `${e.method.toUpperCase()} ${e.path}`));
        if (!already.has(key)) cap.endpoints = [...endpointsOf(cap), canonical];
        result.discrepancies.push({ capability: capName, endpoint: canonical, kind: 'spec-endpoint-recovered' });
      }
    }
  }
  groundTruth._crossValidation = result;
  return result;
}

/** Extract the first balanced top-level {...} JSON object from model text (tolerates code fences and trailing prose). */
export function extractFirstJsonObject(text) {
  const s = String(text ?? '');
  const start = s.indexOf('{');
  if (start === -1) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return s.slice(start, i + 1); }
  }
  return null;
}

/** Invoke tier with async preference (mirrors quiz.mjs:139). */
const invokeTier = (tier, prompt) => (tier.invokeAsync ? tier.invokeAsync(prompt) : tier.invoke(prompt));

/** Full extraction: capable tier + citation verification + provenance.
 *  C5 (spec §6.7): also returns the invocation's `usage` (the four token fields +
 *  costUsd) so the extraction stage's cost is measured, not estimated — kept as a
 *  sibling of groundTruth/dropped rather than folded into the GT object itself
 *  (measurement data, not ground truth). */
export async function extractGroundTruth(corpus, bank, tier, specIndex) {
  const { text, tokensIn, tokensOut, cacheRead, cacheCreation, costUsd } = await invokeTier(tier, buildExtractionPrompt(corpus, bank));
  const jsonStr = extractFirstJsonObject(text);
  if (!jsonStr) throw new Error('extractor returned no JSON object');
  const raw = JSON.parse(jsonStr);
  const { groundTruth, dropped } = verifyCitations(raw, corpus);
  applySpecProvenance(groundTruth, specIndex);
  return { groundTruth, dropped, usage: { tokensIn, tokensOut, cacheRead, cacheCreation, costUsd: costUsd ?? null } };
}

/** Merge N citation-verified ground truths into one answer key (2.3.0, extraction-variance
 *  probe; rewritten 3.0 Task A2 — kills red-team #3): the FACTS channel is single-shot-noisy
 *  (key Jaccard 77%, accept-list exact-set 35%) while the CAPABILITY channel is stable, so:
 *  - a fact survives if present in a MAJORITY of runs; its accept-list is the UNION across
 *    runs (wording variance must widen the key, never flip a correct answer to a fail);
 *  - a capability is a UNION across every run that found it supported, never overwritten
 *    to unsupported just because it was found by a minority of runs (the old rule dropped
 *    genuinely-supported capabilities a single flaky run missed). `endpoints[]` is the
 *    deduped union of every supporting run's endpoints; `confidence` is 'majority' when
 *    the number of supporting runs meets the majority threshold, else 'minority'.
 *  - a capability unsupported in every run that mentioned it stays `{ supported: false }`
 *    with its own confidence (majority/minority of how many runs agreed it's unsupported).
 *  `_ensemble` records per-run composition for drift monitoring; it sits beside
 *  facts/capabilities so existing readers are unaffected. */
export function mergeGroundTruths(groundTruths) {
  const n = groundTruths.length;
  const majority = Math.floor(n / 2) + 1;
  const merged = { facts: {}, capabilities: {}, _ensemble: { runs: n, factKeysPerRun: groundTruths.map((g) => Object.keys(g.facts ?? {})) } };

  const factKeys = new Set(groundTruths.flatMap((g) => Object.keys(g.facts ?? {})));
  for (const key of factKeys) {
    const present = groundTruths.filter((g) => g.facts?.[key]);
    if (present.length < majority) continue;
    const accept = [...new Set(present.flatMap((g) => g.facts[key].accept ?? []))];
    merged.facts[key] = { ...present[0].facts[key], accept };
  }

  const dedupe = (eps) => {
    const seen = new Set();
    return eps.filter((e) => {
      const k = `${e.method.toUpperCase()} ${e.path}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };

  const capKeys = new Set(groundTruths.flatMap((g) => Object.keys(g.capabilities ?? {})));
  for (const key of capKeys) {
    const entries = groundTruths.map((g) => g.capabilities?.[key]).filter(Boolean);
    const supporting = entries.filter((c) => c.supported && endpointsOf(c).length > 0);
    if (supporting.length === 0) {
      if (entries.length > 0) merged.capabilities[key] = { supported: false, confidence: entries.length >= majority ? 'majority' : 'minority' };
      continue;
    }
    const withGraphql = supporting.find((c) => c.graphql);
    merged.capabilities[key] = {
      supported: true,
      endpoints: dedupe(supporting.flatMap(endpointsOf)),
      confidence: supporting.length >= majority ? 'majority' : 'minority',
      citation: supporting[0].citation,
      // D6 (spec §7.4): union semantics, same as endpoints[] — a worked example any single
      // run verified counts; a run missing it (flaky page render, different corpus slice)
      // must never suppress one another run genuinely found.
      hasWorkedExample: supporting.some((c) => c.hasWorkedExample === true),
      ...(withGraphql ? { graphql: withGraphql.graphql } : {}),
    };
  }
  return merged;
}

/** Ensembled extraction (2.3.0): N independent extractions over ONE corpus, merged by
 *  mergeGroundTruths. Sampling note (2026-07-28 relock, A/B validation finding): temperature
 *  is pinned ONLY where the provider exposes it — ollama pins 0 (buildOllamaBody); claude-cli
 *  exposes no temperature control at all, and anthropic-api sends no sampling params (the
 *  Opus 4.8 API path rejects them — see tiers.mjs). Claude-provider runs therefore use
 *  provider-default sampling; per-run variance is absorbed by the majority merge below,
 *  not by a temp pin. Repeat calls carry a byte-identical prompt, so runs 2..N are mostly
 *  prompt-cache reads (~near-free). Dropped lists are aggregated with a run index.
 *  2.5.0 (R11 item 4): the F4 targeted second-pass retry is RETIRED — 2/115 factKeys
 *  recovered in production and it missed the one verifiably in-corpus case (openai
 *  authScheme). Corpus targeting (R1) + D2 carry the goal. Readers must stay tolerant of
 *  `_secondPass` in 2.4.1-era artifacts; new artifacts never carry it. */
export async function extractGroundTruthEnsembled(corpus, bank, tier, specIndex, runs = 3) {
  const gts = [];
  const dropped = [];
  const usages = [];
  for (let i = 0; i < runs; i++) {
    const one = await extractGroundTruth(corpus, bank, tier, specIndex);
    gts.push(one.groundTruth);
    dropped.push(...one.dropped.map((d) => ({ ...d, extractionRun: i + 1 })));
    usages.push(one.usage);
  }
  // C4 (spec §6.4, retention contract): keep the pre-merge, per-run extraction GTs on the
  // merged result as `_runs` — max-granularity retention, everything else (the merge) is
  // derivable from this. Single-run case: snapshot BEFORE assigning `_runs` so the merged
  // object (== gts[0]) never references itself (would otherwise be circular under
  // JSON.stringify).
  const groundTruth = runs === 1 ? gts[0] : mergeGroundTruths(gts);
  groundTruth._runs = runs === 1 ? [{ ...gts[0] }] : gts;
  applySpecProvenance(groundTruth, specIndex);
  crossValidateGroundTruth(groundTruth, specIndex);
  // C5 (spec §6.7): sum each run's invocation usage into one extraction-stage total.
  return { groundTruth, dropped, usage: sumUsage(usages) };
}
