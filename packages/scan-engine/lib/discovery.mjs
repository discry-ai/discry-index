import { parseSpec, COMMON_SPEC_PATHS } from './spec.mjs';

// v1.2 weights carried as v2 starting point (llmsTxtQuality removed — Layer 2's job).
export const DISCOVERY_WEIGHTS = {
  openApiSpec: 5, llmsTxt: 3, robotsTxt: 3, agentsMd: 3, sitemap: 2,
  llmsFullTxt: 1, wellKnownMcp: 1, mcpRegistry: 1,
};

const AI_BOTS = ['gptbot', 'claudebot', 'google-extended'];

/** Second-level label of the hostname — the company-name slug for registry queries.
 * Heuristic, not PSL-aware: co.uk-style domains pick 'co', acceptable for a weight-1 best-effort check. */
export function registrableLabel(domain) {
  const labels = domain.split('.').filter(Boolean);
  return labels.length >= 2 ? labels[labels.length - 2] : labels[0] || domain;
}

export function parseRobotsForAI(robotsTxt) {
  // Build agent -> fully-disallowed map from User-agent groups.
  const groups = [];
  let current = null;
  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();   // RFC 9309: discard comments
    if (!line) continue;
    const [rawKey, ...rest] = line.split(':');
    const key = rawKey.trim().toLowerCase();
    const value = rest.join(':').trim();
    if (key === 'user-agent') {
      if (!current || current.rulesSeen) { current = { agents: [], disallowAll: false, allowAny: false, rulesSeen: false }; groups.push(current); }
      current.agents.push(value.toLowerCase());
    } else if (current) {
      current.rulesSeen = true;                        // ANY directive closes the agent-list phase
      if (key === 'disallow' && value === '/') current.disallowAll = true;
      if (key === 'allow' && value) current.allowAny = true;
    }
  }
  const blockedFor = (bot) => {
    const specific = groups.find((g) => g.agents.includes(bot));
    const wildcard = groups.find((g) => g.agents.includes('*'));
    const g = specific || wildcard;
    return g ? g.disallowAll && !g.allowAny : false;
  };
  const blocked = AI_BOTS.filter(blockedFor);
  if (blocked.length === 0) return 'pass';
  if (blocked.length < AI_BOTS.length) return 'partial';
  return 'fail';
}

export function lintLlmsTxt(text) {
  const oversized = text.length > 50_000;
  const hasHeadings = /^#{1,3} /m.test(text);
  const linkCount = (text.match(/\]\(https?:\/\//g) || []).length;
  const hasDescriptions = /\]\(https?:\/\/[^)]+\)\s*[:—-]\s*\S/.test(text);
  if (!oversized && hasHeadings && linkCount >= 1 && hasDescriptions) return { result: 'pass', detail: `${linkCount} described links` };
  return { result: 'partial', detail: oversized ? 'oversized (>50KB)' : 'missing headings, links, or descriptions' };
}

/** Probe bases for agent-infrastructure files: the root domain, the docs host's origin,
 *  and the docs URL's path prefix (auth0.com/docs style). Root-only probing produced
 *  systematic false-negatives — 7/10 scored pilot APIs served llms.txt on a docs host
 *  the check never looked at (openai's root is even bot-blocked 403 while
 *  developers.openai.com serves llms.txt, llms-full.txt, and links its spec). */
export function discoveryProbeBases(domain, docsUrl) {
  const bases = [`https://${domain}`];
  if (docsUrl) {
    try {
      const u = new URL(docsUrl);
      if (!bases.includes(u.origin)) bases.push(u.origin);
      const path = u.pathname.replace(/\/+$/, '');
      if (path) bases.push(u.origin + path);
    } catch { /* malformed docsUrl: root-only */ }
  }
  return bases;
}

const RESULT_RANK = { pass: 2, partial: 1, fail: 0 };

export async function runDiscovery({ domain, githubOrg, docsUrl }, fetcher) {
  const base = `https://${domain}`;
  const bases = discoveryProbeBases(domain, docsUrl);
  const checks = {};

  // llms.txt: probe every base, keep the best-linting hit (pass > partial); collect all
  // fetched bodies for spec-link discovery below. A 403 anywhere is surfaced as
  // "blocked" — bot-blocking the scanner is signal, not mere absence.
  const llmsBodies = [];
  let bestLlms = null;
  let saw403 = false;
  for (const b of bases) {
    const res = await fetcher.fetchText(`${b}/llms.txt`);
    if (res.status === 403) saw403 = true;
    if (!res.ok || !res.text.trim()) continue;
    llmsBodies.push(res.text);
    const cand = { ...lintLlmsTxt(res.text), url: `${b}/llms.txt`, text: res.text };
    if (!bestLlms || RESULT_RANK[cand.result] > RESULT_RANK[bestLlms.result]) bestLlms = cand;
  }
  checks.llmsTxt = bestLlms
    ? { result: bestLlms.result, detail: bestLlms.detail, url: bestLlms.url }
    : { result: 'fail', detail: saw403 ? 'not found (a probe was bot-blocked: HTTP 403)' : 'not present' };

  // llms-full.txt: presence on any base
  checks.llmsFullTxt = { result: 'fail', detail: 'not present' };
  for (const b of bases) {
    const res = await fetcher.fetchText(`${b}/llms-full.txt`);
    if (res.ok && res.text.trim()) { checks.llmsFullTxt = { result: 'pass', detail: `${res.tokens} tokens`, url: `${b}/llms-full.txt` }; break; }
  }

  // robots.txt AI directives (root domain — the crawl-policy authority)
  const robots = await fetcher.fetchRaw(`${base}/robots.txt`);
  checks.robotsTxt = robots.ok
    ? { result: parseRobotsForAI(robots.body), detail: 'parsed AI-bot rules' }
    : { result: 'fail', detail: 'no robots.txt' };

  // OpenAPI spec: spec links from ANY fetched llms.txt (off-domain allowed — a linked
  // spec is publicly discoverable), then common paths on every base, then conventional
  // GitHub spec repos (e.g. openai/openai-openapi). Validate with the parser.
  checks.openApiSpec = { result: 'fail', detail: 'no publicly accessible spec found', url: null };
  const specCandidates = [];
  for (const body of llmsBodies) {
    for (const m of body.matchAll(/https?:\/\/[^\s)"'<>]+(?:openapi|swagger)[^\s)"'<>]*/gi)) specCandidates.push(m[0]);
  }
  for (const b of bases) for (const p of COMMON_SPEC_PATHS) specCandidates.push(`${b}${p}`);
  if (githubOrg) {
    for (const repo of [`${githubOrg}-openapi`, 'openapi']) {
      for (const branch of ['master', 'main']) {
        for (const file of ['openapi.yaml', 'openapi.json']) {
          specCandidates.push(`https://raw.githubusercontent.com/${githubOrg}/${repo}/${branch}/${file}`);
        }
      }
    }
  }
  for (const url of [...new Set(specCandidates)].slice(0, 36)) {
    const res = await fetcher.fetchRaw(url);
    if (!res.ok) continue;
    const parsed = parseSpec(res.body);
    if (parsed.valid) { checks.openApiSpec = { result: 'pass', detail: `${parsed.endpoints.length} endpoints`, url }; break; }
    if (!checks.openApiSpec.url) checks.openApiSpec = { result: 'partial', detail: `found at ${url} but invalid: ${parsed.reason}`, url };
  }

  // AGENTS.md in primary repo (raw.githubusercontent, default branches)
  checks.agentsMd = { result: 'fail', detail: githubOrg ? 'not found in repo' : 'no github org known' };
  if (githubOrg) {
    for (const branch of ['main', 'master']) {
      const res = await fetcher.fetchRaw(`https://raw.githubusercontent.com/${githubOrg}/${githubOrg}/${branch}/AGENTS.md`);
      const alt = res.ok ? res : await fetcher.fetchRaw(`https://raw.githubusercontent.com/${githubOrg}/.github/${branch}/AGENTS.md`);
      if (alt.ok && alt.body.trim().length > 200) { checks.agentsMd = { result: 'pass', detail: `${alt.body.length} chars` }; break; }
      if (alt.ok && alt.body.trim()) { checks.agentsMd = { result: 'partial', detail: 'present but minimal (<200 chars)' }; break; }
    }
  }

  // sitemap.xml includes docs pages
  const sitemap = await fetcher.fetchRaw(`${base}/sitemap.xml`);
  if (sitemap.ok && sitemap.body.includes('<loc>')) {
    const hasDocs = /<loc>[^<]*(docs|api|reference|developer)[^<]*<\/loc>/i.test(sitemap.body);
    checks.sitemap = hasDocs ? { result: 'pass', detail: 'includes docs pages' } : { result: 'partial', detail: 'present, no docs pages detected' };
  } else {
    checks.sitemap = { result: 'fail', detail: 'not present' };
  }

  // .well-known/mcp.json
  const mcp = await fetcher.fetchRaw(`${base}/.well-known/mcp.json`);
  checks.wellKnownMcp = { result: 'fail', detail: 'not present' };
  if (mcp.ok) {
    try { JSON.parse(mcp.body); checks.wellKnownMcp = { result: 'pass', detail: 'valid JSON' }; }
    catch { checks.wellKnownMcp = { result: 'partial', detail: 'present but malformed' }; }
  }

  // MCP registry listing (best-effort probe of Smithery search; one retry — the probe
  // flapped pass→fail on openai during the 2026-07-10 rerun, so a single transient
  // failure must not flip the check)
  checks.mcpRegistry = { result: 'fail', detail: 'not found in probed registries' };
  const slug = registrableLabel(domain);
  let reg = await fetcher.fetchRaw(`https://registry.smithery.ai/servers?q=${encodeURIComponent(slug)}`);
  if (!reg.ok) reg = await fetcher.fetchRaw(`https://registry.smithery.ai/servers?q=${encodeURIComponent(slug)}`);
  if (reg.ok) {
    const wordRe = new RegExp(`\\b${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    let hit = false;
    try {
      const data = JSON.parse(reg.body);
      const servers = Array.isArray(data) ? data : data.servers || data.results || [];
      hit = servers.some((s) => wordRe.test(String(s.qualifiedName || '')) || wordRe.test(String(s.displayName || s.name || '')));
    } catch {
      hit = new RegExp(`"(qualifiedName|displayName|name)"\\s*:\\s*"[^"]*\\b${slug}\\b`, 'i').test(reg.body);
    }
    if (hit) checks.mcpRegistry = { result: 'pass', detail: `smithery match for "${slug}"` };
  }

  const CREDIT = { pass: 1, partial: 0.5, fail: 0 };
  let earned = 0, possible = 0;
  for (const [name, weight] of Object.entries(DISCOVERY_WEIGHTS)) {
    possible += weight;
    earned += weight * CREDIT[checks[name].result];
  }
  return { checks, score: Math.round((earned / possible) * 1000) / 10, llmsTxtText: bestLlms ? bestLlms.text : null, specUrl: checks.openApiSpec.url || null };
}
