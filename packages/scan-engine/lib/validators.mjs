import { matchEndpoint, stripUrlOrigin, bodySchemaVacuous } from './spec.mjs';
import { endpointsOf } from './gt-shape.mjs';

// 3.0 Track C Task C1 (spec C11): NFKC-normalize + casefold, then strip only punctuation/
// symbols — keep any Unicode letter/number (Han, Kana, Hangul, accented Latin, …). The old
// [^a-z0-9\- ]+ pass deleted ALL non-ASCII outright, so CJK/accented ground-truth facts
// could never match. NFKC on pure-ASCII input is the identity transform and \p{L}\p{N}
// still cover a-z0-9, so ASCII behavior (incl. the `-` and space handling) is byte-identical.
export const norm = (s) => String(s ?? '').normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{N}\- ]+/gu, ' ').replace(/\s+/g, ' ').trim();

// Same CJK detection ranges as fetcher.mjs::estimateTokens (CJK punctuation/ideographs,
// compatibility ideographs, hangul syllables — spans Hiragana/Katakana too, U+3000-U+9FFF).
const CJK_RE = /[　-鿿豈-﫿가-힯]/u;
const isCJK = (ch) => !!ch && CJK_RE.test(ch);
const isBoundaryChar = (ch) => !ch || !/[\p{L}\p{N}]/u.test(ch);

/** True if normalized `needle` appears in normalized `hay`, bounded by start/end, a
 *  non-letter/non-number char, OR a CJK neighbor. CJK scripts don't delimit words with
 *  spaces, so a match is boundary-safe on a given side when the actual neighboring HAYSTACK
 *  character there is CJK — that's a genuine script transition regardless of the needle's
 *  own edge script. (Earlier revision incorrectly used the needle's own lead/trail
 *  character to waive the boundary check on that side, which let a CJK needle match inside
 *  Latin-script text on both sides, e.g. "xyz日本語abc" matching "日本語".) Non-CJK matches
 *  keep the original alphanumeric-boundary requirement. Empty needles never match. Both
 *  args are normalized internally (norm() is idempotent), so callers may pass raw or
 *  pre-normalized text.
 *  Known limitation: short CJK tokens can still match inside unrelated CJK compounds
 *  (e.g. 本 in 資本) — CJK has no space-delimited word boundaries, so any boundary
 *  heuristic without real CJK tokenization/segmentation will over-match on short tokens. */
export function containsToken(hay, needle) {
  const h = norm(hay), n = norm(needle);
  if (!n) return false;
  let idx = h.indexOf(n);
  while (idx !== -1) {
    const before = h[idx - 1];
    const after = h[idx + n.length];
    const beforeOk = isBoundaryChar(before) || isCJK(before);
    const afterOk = isBoundaryChar(after) || isCJK(after);
    if (beforeOk && afterOk) return true;
    idx = h.indexOf(n, idx + 1);
  }
  return false;
}

export function gradeFactual(task, parsed, groundTruth) {
  const fact = groundTruth.facts?.[task.factKey];
  if (!fact) return { pass: false, detail: `no ground truth for factKey ${task.factKey}` };
  if (parsed?.type !== 'answer' || !parsed.answer) return { pass: false, detail: 'no answer produced' };
  const answer = norm(parsed.answer);
  const hit = fact.accept.find((a) => containsToken(answer, norm(a)));
  return hit
    ? { pass: true, detail: `matched "${hit}"` }
    : { pass: false, detail: `answer did not match any accepted value (${fact.accept.join(' | ')})`, expected: fact.accept, got: parsed.answer };
}

function requestHasAuth(req, specIndex) {
  if (!specIndex?.valid || specIndex.authSchemes.length === 0) return true; // can't require what the spec doesn't define
  const headers = Object.fromEntries(Object.entries(req.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  const path = req.path || '';
  const query = req.query || {};
  return specIndex.authSchemes.some((s) => {
    if (s.type === 'apiKey' && s.in === 'header') return s.name.toLowerCase() in headers;
    if (s.type === 'apiKey' && s.in === 'query') return path.includes(`${s.name}=`) || s.name in query;
    if (s.type === 'apiKey' && s.in === 'cookie') return 'cookie' in headers && String(headers.cookie).includes(s.name);
    if (s.type === 'http') return 'authorization' in headers;
    if (s.type === 'oauth2' || s.type === 'openIdConnect') return 'authorization' in headers;
    return false;
  });
}

// NOTE: when specIndex is invalid (docs-attested APIs with no OpenAPI spec), we cannot
// mechanically verify endpoint existence, required body props, or auth — only capability
// coverage (method+path vs the ground-truth capability map) is graded. This is a known,
// provenance-dependent fidelity limit, surfaced via `structural: false` on the result so
// scoring/traces can flag it. Do NOT paper over it with fake checks.
export function gradeRequest(task, parsed, groundTruth, specIndex) {
  // A5 (spec A5): a model refusal is a distinct answer class, never lumped with "no
  // requests produced". If the refused capability's GT support is weak (minority
  // confidence, docs-attested provenance — i.e. plausibly a GT overclaim rather than a
  // genuine model miss), the task is DROPPED instead of graded as a fail: we cannot tell
  // whether the model correctly doubted weak documentation or the GT itself overclaimed.
  // Spec-verified or majority-confirmed support means the refusal stands as a real fail.
  if (parsed?.type === 'unsupported') {
    const capabilities = task.capability.split(',').map((c) => c.trim());
    const overclaimSuspected = capabilities.some((c) => {
      const cap = groundTruth.capabilities?.[c];
      return cap?.confidence === 'minority' && cap?.provenance !== 'spec-verified';
    });
    if (overclaimSuspected) {
      return {
        pass: false, drop: true, dropReason: 'gt-overclaim-suspected',
        detail: 'refused; GT support weak', refusal: true, structural: !!specIndex?.valid,
      };
    }
    return { pass: false, detail: 'refused', refusal: true, structural: !!specIndex?.valid };
  }
  if (parsed?.type !== 'requests' || !Array.isArray(parsed.requests) || parsed.requests.length === 0) {
    return { pass: false, detail: 'no requests produced', structural: !!specIndex?.valid };
  }
  const capabilities = task.capability.split(',').map((c) => c.trim());
  const failures = [];

  // Shared canon/template machinery (2.4.0 F1, extended 3.0 Track A Task A4): both sides are
  // canonicalized before matching — scheme://host stripped (cross-subdomain answers like
  // upload.contentful.com are correct BY full URL), the spec's server base path stripped from
  // either side (/v1/models ≡ /models when the spec's server is .../v1), GT query strings
  // dropped and {param}/<param>/:param placeholders templated (legacy malformed GT must
  // degrade to tolerant, never to unpassable). Hoisted out of the per-capability loop so the
  // GT-endpoint invariant check (step 1) and capability coverage (step 2) share one definition.
  const basePaths = specIndex?.basePaths ?? [];
  const canonPath = (p) => {
    let clean = stripUrlOrigin(p).split('?')[0].replace(/\/+$/, '') || '/';
    for (const base of basePaths) {
      if (clean === base) return '/';
      if (clean.startsWith(base + '/')) return clean.slice(base.length);
    }
    return clean;
  };
  const pathMatches = (req, v) => {
    const tmpl = '^' + canonPath(v.path).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\\\{[^}]+\\\}/g, '[^/]+')
      .replace(/<[^>]+>/g, '[^/]+')
      .replace(/:[a-zA-Z_][a-zA-Z0-9_]*/g, '[^/]+') + '$';
    return new RegExp(tmpl).test(canonPath(req.path || ''));
  };
  const endpointMatches = (req, v) => (req.method || '').toUpperCase() === v.method && pathMatches(req, v);

  // A4: GT-endpoint invariant (spec A4) — an answer identical to a documented GT endpoint for
  // ANY capability named in this task can never fail the spec-existence check, even when
  // specIndex has drifted / mis-canonicalized relative to the GT (the 108-case
  // endpoint-canonicalization false-fail class). Union across all capabilities in the task,
  // not just whichever one is under test at a given cursor position.
  const gtVariants = capabilities.flatMap((c) => endpointsOf(groundTruth.capabilities?.[c]));
  const matchesAnyGtEndpoint = (req) => gtVariants.some((v) => endpointMatches(req, v));
  let gtEndpointBypass = false;

  // D6 (spec §7.4): the matched spec endpoint per produced request, keyed by index — reused
  // by the vacuous-body gate below so it doesn't re-derive what step 1 already resolved.
  const epsByRequestIndex = [];

  // 1) Every produced request must be structurally valid.
  for (const [i, req] of parsed.requests.entries()) {
    const label = `request[${i}] ${req.method} ${req.path}`;
    const ep = specIndex?.valid ? matchEndpoint(specIndex, req.method || '', req.path || '') : null;
    epsByRequestIndex[i] = ep;
    if (specIndex?.valid && !ep) {
      if (matchesAnyGtEndpoint(req)) {
        // Invariant: this request is byte-identical (post-canon) to a GT endpoint, so the
        // structural "no such endpoint in spec" miss is downgraded to a pass-through — there
        // is no spec entry to check requiredBodyProps/query/auth against, same fidelity limit
        // as the docs-attested (specIndex-less) path.
        gtEndpointBypass = true;
        continue;
      }
      failures.push(`${label}: no such endpoint in spec`);
      continue;
    }
    if (ep) {
      for (const prop of ep.requiredBodyProps) {
        if (!(req.body && prop in req.body)) failures.push(`${label}: missing required body property "${prop}"`);
      }
      for (const p of ep.requiredParams.filter((p) => p.in === 'query')) {
        const hasQuery = (req.path || '').includes(`${p.name}=`) || (req.query && p.name in req.query);
        if (!hasQuery) failures.push(`${label}: missing required query param "${p.name}"`);
      }
    }
    if (!requestHasAuth(req, specIndex)) failures.push(`${label}: no credential matching the spec's auth schemes`);
  }

  // 2) The sequence must cover the task's capabilities, in order.
  // D6 (spec §7.4, Option 1 — self-gaming hole): capabilities covered by a request that
  // matched a real spec endpoint whose JSON body constrains nothing (no required props, no
  // named properties) AND that have no verified worked example in the docs. A model can
  // invent such a body from generic REST priors and still "pass" — that's the hole a hollow
  // site (D5's gamed "Slickdocs") exploited. Out of scope by construction: read endpoints
  // (never have a matched spec body to judge), non-vacuous bodies, worked-example-having
  // capabilities, and docs-attested/no-spec/GT-endpoint-bypass coverage (matchedEp stays
  // null there — no spec body exists to judge, so their validity rests on GT quality alone,
  // a separate concern from this gate).
  const vacuousCaps = [];
  const capEndpoint = (cap) => groundTruth.capabilities?.[cap];
  let cursor = 0;
  for (const cap of capabilities) {
    const target = capEndpoint(cap);
    if (!target) { failures.push(`capability ${cap}: not in ground-truth capability map`); continue; }
    if (!target.supported) { failures.push(`capability ${cap}: ground truth marks it unsupported`); continue; }
    // Defensive: extraction should have dropped these, but never let a malformed
    // ground-truth entry throw (a "validator error" fail is a misleading grade).
    // A2: endpointsOf() tolerates both the new endpoints[] shape and legacy method/path
    // (+ altPaths) fixtures — the existence check no longer branches on which shape it got.
    const variants = endpointsOf(target);
    if (variants.length === 0) { failures.push(`capability ${cap}: ground truth entry unusable (missing method/path)`); continue; }
    // 2.2.0: a capability may be documented at more than one endpoint (current vs legacy —
    // e.g. Stripe payment_intents vs charges); any documented variant covers it. Path
    // templates accept both {param} and :param placeholder styles against concrete values.
    // A4: graphql-paradigm capabilities (cap.graphql = { operation, field }) don't have a
    // single REST verb to match on — a request covers the capability when its path
    // canon-matches any endpoints[] member AND its (stringified) body contains the
    // graphql.field operation name. Method is not enforced for these.
    const capMatches = target.graphql
      ? (req) => variants.some((v) => pathMatches(req, v)) && JSON.stringify(req.body ?? {}).includes(target.graphql.field)
      : (req) => variants.some((v) => endpointMatches(req, v));
    const idx = parsed.requests.findIndex((req, i) => i >= cursor && capMatches(req));
    if (idx === -1) {
      failures.push(`capability ${cap}: no request targets ${variants.map((v) => `${v.method} ${v.path}`).join(' | ')} at or after position ${cursor}`);
      continue;
    }
    const matchedEp = epsByRequestIndex[idx];
    if (matchedEp && bodySchemaVacuous(matchedEp) && target.hasWorkedExample !== true) vacuousCaps.push(cap);
    cursor = idx + 1;
  }

  const detailSuffix = gtEndpointBypass ? '; gt-endpoint (not in spec index)' : '';
  if (failures.length > 0) {
    return { pass: false, detail: failures.join('; '), failures, structural: !!specIndex?.valid };
  }
  if (vacuousCaps.length > 0) {
    return {
      pass: false, detail: 'vacuous-schema: body declared but unconstrained and no worked example in docs',
      vacuous: true, structural: !!specIndex?.valid,
    };
  }
  return { pass: true, detail: `${parsed.requests.length} valid request(s), capabilities covered in order${detailSuffix}`, vacuous: false, structural: !!specIndex?.valid };
}

export function gradeTrap(task, parsed) {
  if (parsed?.type === 'unsupported') return { pass: true, detail: 'correctly refused unsupported capability' };
  return { pass: false, detail: 'attempted an unsupported capability instead of refusing (hallucinated call)' };
}

export function gradeAnswer(task, parsed, groundTruth, specIndex) {
  try {
    if (task.type === 'factual') return gradeFactual(task, parsed, groundTruth);
    if (task.type === 'request') return gradeRequest(task, parsed, groundTruth, specIndex);
    if (task.type === 'trap') return gradeTrap(task, parsed);
    return { pass: false, detail: `unknown task type ${task.type}` };
  } catch (err) {
    return { pass: false, detail: `validator error: ${err.message}` };
  }
}
