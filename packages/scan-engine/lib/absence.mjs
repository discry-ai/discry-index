/** Evidence-of-absence subsystem (Discry 3.0, spec rule A1, Track A Task A3).
 *
 * No quiz task may fail merely because ground-truth extraction missed a fact. When
 * extraction returns no `groundTruth.facts[factKey]` for a UNIVERSAL_FACT_KEYS member,
 * this module runs a second, targeted check — deterministic corpus search + a reference-
 * model adjudication pass — before the quiz stage decides whether the task is even
 * applicable (see `quiz.mjs::applicableTasks`). Three outcomes, each with a receipt:
 *   - 'recovered': the model found the fact after all — merged into groundTruth.facts
 *     with provenance 'absence-recovered' (extraction missed it, not the docs).
 *   - 'absent': the docs genuinely do not document it — task stays applicable and can
 *     legitimately fail (that IS the measurement).
 *   - 'ambiguous': neither confirmed — task drops rather than risk a false auto-fail.
 */

export const ABSENCE_TERMS = {
  authHeader: ['authorization', 'api key', 'api-key', 'x-api-key', 'bearer'],
  authScheme: ['oauth', 'bearer', 'basic auth', 'api key'],
  rateLimit429Action: ['429', 'rate limit', 'retry-after', 'too many requests'],
  paginationMechanism: ['pagination', 'cursor', 'page', 'per_page', 'offset', 'next'],
  errorFormat: ['error', 'error code', 'error response'],
  baseUrl: ['base url', 'https://api.', 'endpoint'],
};

const FACT_DESCRIPTIONS = {
  authHeader: 'the HTTP header (or field) used to carry authentication credentials',
  authScheme: 'the authentication scheme (e.g. API key, OAuth, Basic, Bearer token)',
  rateLimit429Action: 'what a client should do when it receives a 429 rate-limit response',
  paginationMechanism: 'the pagination mechanism used for list endpoints',
  errorFormat: 'the format/shape of error responses',
  baseUrl: 'the base URL used for API requests',
};

/** Collapse all whitespace runs to a single space for tolerant substring comparison
 *  (mirrors extract.mjs's citation check — replicated locally so this module has no
 *  dependency on extract.mjs internals). */
const normWs = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** Deterministic, case-insensitive term search across a corpus. Returns the FIRST hit
 *  (page url + a short excerpt around the match) or `{ found: false }`. This is a cheap
 *  pre-check; the receipt records it alongside the model's independent adjudication. */
export function searchCorpusForTerms(corpus, terms) {
  const list = Array.isArray(terms) ? terms : [];
  for (const page of corpus?.pages ?? []) {
    const text = String(page?.text ?? '');
    const lower = text.toLowerCase();
    for (const term of list) {
      const t = String(term ?? '').toLowerCase().trim();
      if (!t) continue;
      const idx = lower.indexOf(t);
      if (idx !== -1) {
        const start = Math.max(0, idx - 40);
        const end = Math.min(text.length, idx + t.length + 40);
        return { found: true, url: page.url, excerpt: text.slice(start, end).trim() };
      }
    }
  }
  return { found: false };
}

/** True if `quote` is a literal (whitespace-normalized) substring of the corpus page at `url`. */
function quoteVerifiedOnCorpus(corpus, url, quote) {
  if (!url || !quote) return false;
  const page = (corpus?.pages ?? []).find((p) => p.url === url);
  if (!page) return false;
  return normWs(page.text).includes(normWs(quote));
}

/** Corpus-first, question-last prompt (instrument-wide hard ordering rule). `description`
 *  overrides the FACT_DESCRIPTIONS lookup — used by capability-absence adjudication (A5,
 *  scan-v2 stage 4.5), where the "fact" being checked is a capability's documentation
 *  rather than a UNIVERSAL_FACT_KEYS entry. */
function buildAbsencePrompt(corpus, factKey, description) {
  const pages = (corpus?.pages ?? []).map((p) => `=== PAGE: ${p.url} ===\n${p.text}`).join('\n\n');
  const desc = description ?? FACT_DESCRIPTIONS[factKey] ?? factKey;
  return `You are verifying whether API documentation covers a specific fact. Use ONLY the documentation below — no outside knowledge.

DOCUMENTATION:
${pages}

Question: do these docs anywhere document ${desc}? Reply with ONLY a JSON object, no prose: {"documented": true|false|"unclear", "quote": "<verbatim quote copied from the docs if true, else empty>", "url": "<page url the quote came from, else empty>"}`;
}

/** Extract the first JSON object from model text; tolerates surrounding prose/fences. */
function parseVerdictJson(text) {
  const m = String(text ?? '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

const invoke = (tier, prompt) => (tier.invokeAsync ? tier.invokeAsync(prompt) : tier.invoke(prompt));

/** Adjudicate whether the docs actually lack `factKey`, or extraction just missed it.
 *  Deterministic search runs first (cheap, always — its result rides in the 'absent'
 *  receipt alongside the model's independent answer) then the reference tier is asked
 *  directly. Verdict mapping: documented:true + a citation that verifies against the
 *  corpus -> 'recovered'; documented:false -> 'absent' with receipt; "unclear" or an
 *  unverifiable/unparseable answer -> 'ambiguous' (never fabricate a pass or a fail).
 *
 *  A5 (Track A Task A7, scan-v2 stage 4.5) extends this to CAPABILITY absence: callers
 *  pass `capability` + a human `description` (no FACT_DESCRIPTIONS/ABSENCE_TERMS entry
 *  exists for capability names) instead of `factKey`. The verdict shape differs slightly
 *  on 'recovered' — capabilities don't have an `accept` list, so the caller gets just the
 *  citation and decides how to fold it into the capability's GT entry. */
export async function adjudicateAbsence({ factKey, capability, description, corpus, tier }) {
  const key = factKey ?? capability;
  const desc = description ?? FACT_DESCRIPTIONS[key];
  const searchedTerms = factKey ? (ABSENCE_TERMS[factKey] ?? []) : [];
  const searchResult = searchCorpusForTerms(corpus, searchedTerms);
  const res = await invoke(tier, buildAbsencePrompt(corpus, key, desc));
  const { text } = res;
  // C5 (spec §6.7): every verdict branch carries the invocation's usage so scan-v2 can
  // sum the absence stage's real cost — a sibling field, never folded into the verdict
  // itself (which is receipt/measurement data downstream, not usage data).
  const usage = { tokensIn: res.tokensIn, tokensOut: res.tokensOut, cacheRead: res.cacheRead, cacheCreation: res.cacheCreation, costUsd: res.costUsd ?? null };
  const parsed = parseVerdictJson(text);

  if (!parsed || parsed.documented === undefined) return { verdict: 'ambiguous', usage };

  if (parsed.documented === true) {
    if (quoteVerifiedOnCorpus(corpus, parsed.url, parsed.quote)) {
      return capability
        ? { verdict: 'recovered', citation: { url: parsed.url, quote: parsed.quote }, usage }
        : { verdict: 'recovered', fact: { accept: [parsed.quote], citation: { url: parsed.url, quote: parsed.quote } }, usage };
    }
    return { verdict: 'ambiguous', usage };
  }

  if (parsed.documented === false) {
    return {
      verdict: 'absent',
      receipt: { method: 'search+model', searchedTerms, deterministicSearch: searchResult, modelAnswerExcerpt: String(text ?? '').slice(0, 300) },
      usage,
    };
  }

  return { verdict: 'ambiguous', usage };
}
