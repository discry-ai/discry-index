// F6 docsUnreachable fallback pass (2.5.0, R3 — plan3 spec 2026-07-18).
//
// Before any docsUnreachable verdict stands, the scanner must actively try to falsify
// it: 3 of the 22 wave-era docsUnreachable slugs were crawl bugs, not docs quality
// (datadog: server-rendered docs + llms.txt recorded as 3k tokens; bitbucket: crawl
// anchored on the SPA portal root while a deep REST page serves 18k readable words;
// airbyte: 42k-word llms.txt yet a starved corpus), and 1 was a broken target
// (apicurio docsUrl = unresolvable `.local`). Probes, in order:
//   1. docsUrl resolution check — a DNS-dead docsUrl is a config bug, not docs evidence;
//   2. llms.txt linked-page plain fetch — readable links falsify the verdict by
//      construction (the vendor explicitly published them for agents);
//   3. docs./developer./developers./api. subdomain patterns + `.md` suffix variants.
// EVERY tried URL + outcome is recorded and published in
// score.json.docsUnreachableEvidence[] so the verdict ships self-documenting (R14).
// Readable finds are returned as extra crawl seeds for a second assembleCorpus pass;
// the fallback itself never scores anything.

import { extractLinks, urlPriorityTier } from './corpus.mjs';

// Blocked-vs-unreachable (2.5.1, operator ruling 2026-07-22): receipts showing the
// site actively refusing agent fetches (401/403/429/451) are a DIFFERENT finding
// than absent docs — "blocks agent crawlers" is published as its own verdict so a
// bot-walled B-grade API (contentful, 429 across every probe) is never conflated
// with a site that simply has no readable docs surface. Both stay rule-based F +
// unranked; only the label and the story differ.
const BLOCK_STATUSES = new Set([401, 403, 429, 451]);

/**
 * Classify a failed reachability verdict from its F6 evidence.
 * Looks only at fetch-failed probes that got a real HTTP answer (status > 0 —
 * DNS/socket failures say nothing about intent). If half or more of those were
 * refusals (401/403/429/451), the docs are walled, not missing.
 * Returns 'blocked' | 'docs-unreachable'.
 */
export function classifyUnreachable(evidence) {
  const httpFailed = (evidence ?? []).filter((e) => e.outcome === 'fetch-failed' && e.status > 0);
  if (httpFailed.length === 0) return 'docs-unreachable';
  const refused = httpFailed.filter((e) => BLOCK_STATUSES.has(e.status)).length;
  return refused * 2 >= httpFailed.length ? 'blocked' : 'docs-unreachable';
}

const SUBDOMAIN_PREFIXES = ['docs', 'developer', 'developers', 'api'];
const MAX_LLMS_LINK_PROBES = 12;

/** Only docs-like URLs may become rescue seeds: pattern tier <= 2 (reference/docs
 *  paths), `.md` agent mirrors, or a docs-ish host (docs./developer(s)./api. or the
 *  docsUrl host). A marketing page listed in llms.txt must NEVER rescue reachability —
 *  seeding it would make its host count as a docs host and reintroduce the xero shape
 *  (marketing tokens standing in for unreadable docs). */
function docsLike(url, domain, docsUrl) {
  try {
    const { hostname, pathname } = new URL(url);
    if (SUBDOMAIN_PREFIXES.some((p) => hostname === `${p}.${domain}`)) return true;
    try { if (docsUrl && hostname === new URL(docsUrl).hostname) return true; } catch { /* malformed docsUrl */ }
    return urlPriorityTier(url) <= 2 || pathname.endsWith('.md');
  } catch { return false; }
}

/** Registrable-ish root of the target domain for subdomain-pattern probes. */
function probeHosts(domain, docsUrl) {
  const hosts = SUBDOMAIN_PREFIXES.map((p) => `${p}.${domain}`);
  try { if (docsUrl) hosts.push(new URL(docsUrl).hostname); } catch { /* recorded by the resolution probe */ }
  return [...new Set(hosts)];
}

/**
 * Run the F6 fallback probes. Returns:
 *   evidence[] — every tried URL: { url, kind, status, tokens, outcome, error? }
 *   seedUrls[] — readable URLs to feed a second assembleCorpus pass as extra seeds
 * outcome vocabulary: 'readable' (>= minPageTokens of plain-fetch text),
 * 'thin' (fetched but below the bar), 'fetch-failed' (network/DNS/HTTP error).
 */
export async function runDocsUnreachableFallback({ domain, docsUrl }, fetcher, { minPageTokens = 40 } = {}) {
  const evidence = [];
  const seedUrls = new Set();
  const tried = new Set();

  const probe = async (url, kind) => {
    if (tried.has(url)) return null;
    tried.add(url);
    const res = await fetcher.fetchText(url);
    const readable = res.ok && res.tokens >= minPageTokens;
    const entry = {
      url, kind,
      status: res.status ?? 0,
      tokens: res.tokens ?? 0,
      outcome: readable ? 'readable' : res.ok ? 'thin' : 'fetch-failed',
      ...(res.error ? { error: res.error } : {}),
    };
    evidence.push(entry);
    return { res, readable };
  };

  // 1. docsUrl resolution check (catches the apicurio `.local` bug: status 0 + DNS error).
  if (docsUrl) {
    const r = await probe(docsUrl, 'docsUrl-resolution');
    if (r?.readable) seedUrls.add(docsUrl);
  }

  // 2. llms.txt linked-page plain fetch — root domain + docs-ish hosts.
  const llmsCandidates = [`https://${domain}/llms.txt`, ...probeHosts(domain, docsUrl).map((h) => `https://${h}/llms.txt`)];
  const llmsLinks = [];
  for (const url of llmsCandidates) {
    const r = await probe(url, 'llms-txt');
    if (r?.res?.ok && r.res.text.trim()) llmsLinks.push(...extractLinks(r.res.text, domain));
  }
  const docsLinks = [...new Set(llmsLinks)].filter((l) => docsLike(l, domain, docsUrl));
  for (const link of docsLinks.slice(0, MAX_LLMS_LINK_PROBES)) {
    const r = await probe(link, 'llms-link');
    if (r?.readable) seedUrls.add(link);
  }

  // 3. Subdomain-pattern roots + `.md` suffix variants of the docsUrl.
  for (const host of probeHosts(domain, docsUrl)) {
    const r = await probe(`https://${host}/`, 'subdomain-probe');
    if (r?.readable) seedUrls.add(`https://${host}/`);
  }
  if (docsUrl) {
    const mdVariant = docsUrl.replace(/\/+$/, '') + '.md';
    const r = await probe(mdVariant, 'md-variant');
    if (r?.readable) seedUrls.add(mdVariant);
  }

  return { evidence, seedUrls: [...seedUrls] };
}
