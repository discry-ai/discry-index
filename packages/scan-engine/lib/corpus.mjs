import { createHash } from 'node:crypto';

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** Extract absolute links from markdown/plain text, restricted to the API's domain (any subdomain). */
export function extractLinks(text, domain) {
  const found = new Set();
  for (const m of text.matchAll(/https?:\/\/[^\s)"'<>\]]+/g)) {
    const url = m[0].replace(/[.,;:!?]+$/, '');
    try {
      const host = new URL(url).hostname;
      if (host === domain || host.endsWith('.' + domain)) found.add(url.split('#')[0]);
    } catch { /* skip malformed */ }
  }
  return [...found];
}

const TIER1_RE = /\/(reference|api|docs\/api|authentication|auth|errors?|rate-?limits?|limits|pagination|webhooks?|idempotency)(\/|$|\.|\?)/i;
const TIER2_RE = /\/(docs|developers?|documentation|guides?)(\/|$|\.|\?)/i;
// Guide-ish tier-1 paths (2.2.0): a whole docs site under /api/ makes everything tier 1,
// so pricing/guides/model-cards crowded reference pages out of the budget (openai pilot:
// three near-identical model cards in, /api/reference/* out). These demote HALF a tier in
// dequeue order — still ahead of general docs, but behind real reference pages.
const TIER1_GUIDE_RE = /\/(guides?|tutorials?|quickstart|getting-started|examples?|samples?|pricing|libraries|sdks?|changelog|release-notes|blog|models\/[^/]+)(\/|$|\.|\?)/i;

/** 0 = explicitly prioritized, 1 = API-reference paths, 2 = general docs, 3 = rest. */
export function urlPriorityTier(url, priorityUrls = new Set()) {
  if (priorityUrls.has(url)) return 0;
  let path;
  try { path = new URL(url).pathname; } catch { return 3; }
  if (TIER1_RE.test(path)) return 1;
  if (TIER2_RE.test(path)) return 2;
  return 3;
}

const REFERENCE_RE = /\/(reference|api-reference)(\/|$|\.|\?)/i;
// Core-topic pages (2.4.0, F3): every factual bank quizzes errors / rate limits /
// pagination / limits universally — when the crawl misses these pages the questions
// auto-fail regardless of the docs (openai: pagination page never fetched while one
// resource subtree took 10/16 slots). They dequeue ahead of even /reference/ pages.
const CORE_TOPIC_RE = /\/(errors?|rate-?limits?|limits|pagination)(\/|$|\.|\?)/i;

/** Dequeue-order refinement within tier 1 (manifest tier stays integer):
 *  core-topic pages rank 0.7, explicit /reference/ pages rank 0.75 (endpoint docs are
 *  what extraction and request tasks live on), guide-ish pages rank 1.5, the rest 1. */
function tier1Refinement(url, tier) {
  if (tier !== 1) return 0;
  try {
    const path = new URL(url).pathname;
    if (CORE_TOPIC_RE.test(path)) return -0.3;
    if (REFERENCE_RE.test(path)) return -0.25;
    if (TIER1_GUIDE_RE.test(path)) return 0.5;
    return 0;
  } catch { return 0; }
}

/** Subtree diversity key (2.4.0, F3): hostname + first three path segments — the unit a
 *  docs-site resource section occupies (…/docs/api-reference/responses). Shallow paths
 *  key to themselves, so small sites are never throttled. */
export function subtreeKey(url) {
  try {
    const { hostname, pathname } = new URL(url);
    return hostname + '/' + pathname.split('/').filter(Boolean).slice(0, 3).join('/');
  } catch { return url; }
}

/** Ben's policy (2026-07-10): agent-unreachable docs are a rule-based F, never a withheld
 *  grade — "what is the defense for saying it's agent-ready?". Docs are unreachable when
 *  the pages fetched from the docs hosts (docsUrl host + its redirect target) total fewer
 *  agent-readable tokens than minTokens — the xero shape: JS-shell docs pages while the
 *  budget fills with root-domain marketing. Without a docsUrl the whole corpus is the
 *  best available proxy. Callers score comprehension 0 with an explicit reason. */
export function assessDocsReachability(corpus, docsUrl, minTokens) {
  const hostOf = (u) => { try { return new URL(u).hostname; } catch { return null; } };
  if (!docsUrl) {
    const total = corpus.pages.reduce((s, p) => s + p.tokens, 0);
    return { docsHostTokens: total, unreachable: total < minTokens };
  }
  const docsHosts = new Set([hostOf(docsUrl), ...(corpus.docsSeedHosts ?? [])].filter(Boolean));
  const docsHostTokens = corpus.pages.filter((p) => docsHosts.has(hostOf(p.url))).reduce((s, p) => s + p.tokens, 0);
  return { docsHostTokens, unreachable: docsHostTokens < minTokens };
}

// Endpoint-signature scoring (2.5.0, R1 — probe-gated): request-channel sparsity
// (55/144 quizzed slugs extract 0 supported capabilities) traces to corpora that never
// include the pages where `METHOD /path` endpoint documentation lives. A page's
// endpoint-signature count is the number of `GET|POST|PUT|DELETE|PATCH /path-like`
// patterns in its text — the raw material request-task GT extraction feeds on.
const ENDPOINT_SIG_RE = /\b(GET|POST|PUT|DELETE|PATCH)\s+(?:https?:\/\/[^\s]+|\/[A-Za-z0-9_{}<>:.~%,-]+(?:\/[A-Za-z0-9_{}<>:.~%,-]*)*)/g;

export function countEndpointSignatures(text) {
  return (String(text ?? '').match(ENDPOINT_SIG_RE) ?? []).length;
}

// Locale prefix like /fr-fr/ or /de/ at the start of a pathname, ONLY when more
// path follows (the lookahead) — so /ai alone never strips. Residual risk
// (accepted): a genuine 2-letter section with children, e.g. /ai/overview,
// false-matches and gets normalized to /overview for dedupe; worst case one
// such page is skipped as a "locale variant" of a same-named sibling.
const LOCALE_PREFIX_RE = /^\/([a-z]{2}(-[a-z]{2,4})?)\/(?=.)/i;

/** host+path with ONE leading locale segment stripped — for dedupe only, never for fetching. */
function localeNormKey(url) {
  try {
    const { hostname, pathname } = new URL(url);
    return hostname + pathname.replace(LOCALE_PREFIX_RE, '/');
  } catch { return url; }
}

/**
 * Assemble the quiz corpus by following the discovery chain:
 * seeds (llms.txt, docsUrl, domain root) -> priority-ordered crawl over surfaced
 * same-domain links, stopping at budgetTokens. Each dequeue picks the lowest-tier
 * queued URL (see urlPriorityTier; stable by discovery order within a tier), so
 * the token budget goes to API-reference pages before marketing pages.
 * Unconditional tier 0 is reserved for caller-supplied priorityUrls (e.g. spec
 * docUrls) and the docsUrl seed (the caller's Set is never mutated). Links
 * listed on ANY llms.txt page (seed or discovered, e.g. docs.<domain>/llms.txt)
 * get a MIN-TIER guarantee instead of absolute promotion: docs-like links
 * (pattern tier <= 2, or pathname ending in .md — agent-facing doc mirrors) are
 * ranked at min(patternTier, 2), so an llms.txt listing guarantees
 * agent-relevance while /api|/reference-pattern pages (tier 1) still outrank
 * conceptual .md pages (tier 2). Marketing links listed in llms.txt keep their
 * pattern tier. Any DISCOVERED link whose pathname ends in /llms.txt is
 * promoted to tier 1, so nested doc-site indexes are fetched early. llms.txt
 * pages themselves are NAVIGATION, not content: their links are extracted and
 * promoted, but they are never pushed into pages/manifest and consume no
 * budget. Locale near-duplicates (e.g. /fr-fr/payments/auth after
 * /payments/auth was fetched) are skipped via locale-normalized host+path
 * dedupe. Pages whose finalUrl redirects off-domain are skipped entirely.
 * Pages larger than maxPageTokens (default Infinity) are truncated head-first
 * to oversizeHeadTokens (default: maxPageTokens) instead of being skipped —
 * large reference pages front-load the endpoints/auth/params agents need, so
 * keeping the head beats discarding the page wholesale (skipping starved
 * cloudflare's corpus to 4,229/60,000 tokens, 2026-07-04). The head is kept
 * CHEAP: charging oversize pages the full inclusion cap let enumeration
 * mega-pages crowd endpoint pages out of the budget (stripe chunk 1
 * 2026-07-09: 5 truncated hogs = 75% of budget, zero endpoint pages, 0/7
 * request tasks applicable). Truncated pages are flagged truncatedPage=true in
 * pages/manifest and still charged to the budget at the capped size; their
 * links are still extracted/queued from the FULL (pre-truncation) text, since
 * big enumeration/index pages often link to the endpoint pages we actually
 * want. The count of truncated pages that actually enter the corpus (not raw
 * truncation events — a truncated page can still be dropped by the budget
 * check) is returned as oversizedTruncated. Pages
 * that would exceed the budget are skipped
 * (truncated=true) rather than partially included. The crawl is hard-bounded:
 * at most maxFetches fetchText calls (llms.txt navs don't count toward the
 * 60-page cap, so an unbounded link graph would otherwise crawl forever), and
 * once the budget is effectively exhausted (truncated with
 * <500 tokens of headroom) the loop breaks instead of draining the queue.
 * Manifest entries record each page's tier.
 */
export async function assembleCorpus({ domain, docsUrl }, fetcher, { budgetTokens, maxPageTokens = Infinity, oversizeHeadTokens = maxPageTokens, minPageTokens = 0, maxFetches = 150, priorityUrls = new Set(), subtreePageCap = Infinity, endpointPageQuota = 0, endpointSignatureMin = 3, extraSeeds = [] }) {
  // extraSeeds (2.5.0, F6): fallback-discovered readable URLs join the initial queue at
  // tier 0 — priorityUrls alone can't reach a page the crawl never discovers.
  const seeds = [`https://${domain}/llms.txt`, docsUrl, `https://${domain}/`, ...extraSeeds].filter(Boolean);
  const queue = [...seeds];
  const visited = new Set();
  const normSeen = new Set(); // locale-normalized host+path of pages already in the corpus (Fix A)
  const pages = [];
  let totalTokens = 0;
  let generalTokens = 0; // tokens consumed by non-endpoint pages (R1 quota accounting)
  let endpointPages = 0; // endpoint-dense pages accepted into the corpus
  const deferredGeneral = []; // general pages turned away by the quota cap — backfill candidates
  let truncated = false;
  let oversizedTruncated = 0;
  let shellPages = 0; // near-empty (JS-shell) pages skipped as content (2.2.0)
  const docsSeedHosts = []; // docsUrl host + its redirect target (for assessDocsReachability)
  if (docsUrl) { try { docsSeedHosts.push(new URL(docsUrl).hostname); } catch { /* malformed docsUrl */ } }
  // F6 rescue seeds are demonstrated-readable docs surfaces: their hosts count as docs
  // hosts for reachability, else a rescue via docs.<domain> could never clear the bar.
  for (const s of extraSeeds) { try { const h = new URL(s).hostname; if (!docsSeedHosts.includes(h)) docsSeedHosts.push(h); } catch { /* skip malformed */ } }
  let fetchCount = 0;

  const priority = new Set(priorityUrls);
  if (docsUrl) priority.add(docsUrl);
  for (const s of extraSeeds) priority.add(s); // F6 rescue seeds fetch at tier 0
  const promoted = new Map(); // url -> min-tier guarantee earned by an llms.txt listing

  const onDomain = (u) => { try { const h = new URL(u).hostname; return h === domain || h.endsWith('.' + domain); } catch { return false; } };
  const isLlmsTxt = (u) => { try { return new URL(u).pathname.endsWith('/llms.txt'); } catch { return false; } };
  const promotable = (u) => { try { return urlPriorityTier(u) <= 2 || new URL(u).pathname.endsWith('.md'); } catch { return false; } };
  // effTier is memoized: each dequeue linearly rescans the queue, so uncached
  // regex evaluation is O(queue² · regex) as the queue grows into the thousands.
  // The priority set never changes mid-run; promotions invalidate via promote().
  const tierCache = new Map();
  const baseTier = (u) => priority.has(u)
    ? 0
    : (promoted.has(u) ? Math.min(urlPriorityTier(u), promoted.get(u)) : urlPriorityTier(u));
  const effTier = (u) => {
    let t = tierCache.get(u);
    if (t === undefined) {
      const b = baseTier(u);
      t = b + tier1Refinement(u, b); // 2.2.0: reference pages dequeue at 0.75, guide-ish at 1.5
      tierCache.set(u, t);
    }
    return t;
  };
  const promote = (u, minTier) => {
    const next = Math.min(minTier, promoted.get(u) ?? minTier);
    if (next !== promoted.get(u)) { promoted.set(u, next); tierCache.delete(u); }
  };

  // 2.4.0 (F3): subtree diversity — once a subtree has contributed subtreePageCap pages
  // to the corpus, its remaining queued pages take a +2 dequeue penalty (behind general
  // docs, ahead of "rest"), so one resource section can't monopolize the budget
  // (openai: 10/16 pages one subtree; contentful: ~24/37 webhooks). Penalty is dynamic
  // (accepted counts grow), so it stays OUT of the memoized tierCache.
  const acceptedBySubtree = new Map();
  const subtreePenalty = (u) => ((acceptedBySubtree.get(subtreeKey(u)) ?? 0) >= subtreePageCap ? 2 : 0);
  const dequeueRank = (u) => effTier(u) + subtreePenalty(u);

  while (queue.length > 0 && pages.length < 60) {
    if (fetchCount >= maxFetches) { truncated = true; break; } // hard crawl bound (queue is non-empty here)
    if (truncated && budgetTokens - totalTokens < 500) break; // budget exhausted: nothing meaningful fits
    let best = 0;
    for (let i = 1; i < queue.length; i++) {
      if (dequeueRank(queue[i]) < dequeueRank(queue[best])) best = i;
    }
    const url = queue.splice(best, 1)[0];
    if (visited.has(url)) continue;
    visited.add(url);
    if (normSeen.has(localeNormKey(url))) continue; // locale near-duplicate of a fetched page (Fix A)
    fetchCount += 1;
    const res = await fetcher.fetchText(url);
    const resolved = res.finalUrl || url;
    if (docsUrl && url === docsUrl && res.finalUrl) {
      try { const h = new URL(res.finalUrl).hostname; if (!docsSeedHosts.includes(h)) docsSeedHosts.push(h); } catch { /* ignore */ }
    }
    if (!onDomain(resolved)) { visited.add(resolved); continue; } // off-domain redirect: treat like a failed fetch
    if (!res.ok || !res.text.trim()) continue;
    if (resolved !== url && visited.has(resolved)) continue;
    visited.add(resolved);
    if (resolved !== url && normSeen.has(localeNormKey(resolved))) continue;
    const htmlLinks = (res.links || []).filter(onDomain);
    const links = [...htmlLinks, ...extractLinks(res.text, domain)];
    if (isLlmsTxt(url) || isLlmsTxt(resolved)) {
      // Fix B: llms.txt is navigation, not content — extract + promote its links,
      // but never push it into pages/manifest and never charge it to the budget.
      for (const l of links) if (promotable(l)) promote(l, 2);
    } else if (res.tokens < minPageTokens) {
      // 2.2.0: near-empty page — a JS shell rendered without a browser (xero: 17–21-token
      // "docs" pages). Not content; links (already extracted below) still crawl.
      shellPages += 1;
    } else {
      let text = res.text, tokens = res.tokens, truncatedPage = false;
      if (tokens > maxPageTokens) {
        // Fix D2: over the per-page cap — truncate head-first instead of skipping wholesale.
        // Skipping starved cloudflare's corpus to 4k/60k (146 pages dropped, 2026-07-04);
        // reference pages front-load endpoints/auth, so the head is the valuable part.
        // 2.0.2-dev: the kept head is oversizeHeadTokens, NOT the inclusion cap — at the
        // cap, enumeration mega-pages crowded endpoint pages out of the budget entirely.
        let cut = Math.floor(text.length * (oversizeHeadTokens / tokens));
        const nl = text.lastIndexOf('\n', cut);
        if (nl > cut * 0.8) cut = nl; // snap to a line boundary unless it costs >20% of the kept head
        text = text.slice(0, cut);
        tokens = oversizeHeadTokens;
        truncatedPage = true;
      }
      // 2.5.0 (R1, probe-gated): endpoint-signature budget reservation. Pages dense in
      // `METHOD /path` patterns (>= endpointSignatureMin signatures) may draw on the FULL
      // budget; general pages are capped at (1 - endpointPageQuota) of it — so a quota
      // share of the corpus is held for the pages request-task extraction feeds on, and
      // marketing/guide pages can no longer crowd every endpoint page out. The reserve is
      // SOFT: general pages the cap turns away are DEFERRED, and any reserve the crawl
      // never fills with endpoint pages is backfilled from them after the loop —
      // endpoint-free sites must keep their full 60k corpus, never starve to 65%
      // (probe finding, 2026-07-19: aws/docker/digitalocean lost ~21k tokens under a
      // hard reserve). quota 0 = off (byte-identical to 2.4.1 behavior).
      const endpointSignatures = countEndpointSignatures(text);
      const isEndpointPage = endpointPageQuota > 0 && endpointSignatures >= endpointSignatureMin;
      if (totalTokens + tokens > budgetTokens) { truncated = true; continue; }
      if (endpointPageQuota > 0 && !isEndpointPage
          && generalTokens + tokens > budgetTokens * (1 - endpointPageQuota)) {
        deferredGeneral.push({ url, resolved, text, tokens, truncatedPage, endpointSignatures });
        continue; // reserve headroom stays open for endpoint pages; may backfill below
      }
      if (truncatedPage) oversizedTruncated += 1; // count only truncated pages that enter the corpus
      totalTokens += tokens;
      if (!isEndpointPage) generalTokens += tokens;
      if (isEndpointPage) endpointPages += 1;
      normSeen.add(localeNormKey(url));
      normSeen.add(localeNormKey(resolved));
      const tier = Math.min(baseTier(url), baseTier(resolved)); // manifest carries the unrefined tier
      pages.push({ url: resolved, text, tokens, hash: sha256(text), tier, truncatedPage, endpointSignatures });
      const st = subtreeKey(resolved);
      acceptedBySubtree.set(st, (acceptedBySubtree.get(st) ?? 0) + 1); // F3 subtree cap accounting
    }
    for (const link of links) {
      // Fix C: nested llms.txt indexes (e.g. docs.<domain>/llms.txt) fetch at tier 1.
      if (isLlmsTxt(link)) promote(link, 1);
      if (!visited.has(link)) queue.push(link);
    }
  }

  // R1 soft-reserve backfill: reserve budget the crawl never spent on endpoint pages goes
  // back to the deferred general pages, in the order the crawl chose them. Never exceeds
  // the page cap; skipped deferrals count as truncation (they were real content).
  for (const d of deferredGeneral) {
    if (pages.length >= 60) { truncated = true; break; }
    if (normSeen.has(localeNormKey(d.url)) || normSeen.has(localeNormKey(d.resolved))) continue;
    if (totalTokens + d.tokens > budgetTokens) { truncated = true; continue; }
    if (d.truncatedPage) oversizedTruncated += 1;
    totalTokens += d.tokens;
    generalTokens += d.tokens;
    normSeen.add(localeNormKey(d.url));
    normSeen.add(localeNormKey(d.resolved));
    const tier = Math.min(baseTier(d.url), baseTier(d.resolved));
    pages.push({ url: d.resolved, text: d.text, tokens: d.tokens, hash: sha256(d.text), tier, truncatedPage: d.truncatedPage, endpointSignatures: d.endpointSignatures });
    const st = subtreeKey(d.resolved);
    acceptedBySubtree.set(st, (acceptedBySubtree.get(st) ?? 0) + 1);
  }

  if (pages.length >= 60 && queue.length > 0) truncated = true;

  const manifest = pages.map(({ url, tokens, hash, tier, truncatedPage, endpointSignatures }) => ({ url, tokens, hash, tier, truncatedPage, endpointSignatures }));
  const corpusHash = sha256(manifest.map((p) => p.hash).sort().join(''));
  return { pages, manifest, corpusHash, totalTokens, truncated, oversizedTruncated, shellPages, docsSeedHosts, endpointPages };
}
