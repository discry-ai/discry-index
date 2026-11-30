// HTTP fetching for scans. All network access in the harness goes through
// createFetcher so tests can inject a fake with the same interface.
export function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

// 3.0 Track C Task C1 (spec C11): CJK scripts pack far more meaning per character than
// Latin text, so the flat len/4 estimate under-budgets CJK-heavy pages badly. CJK
// characters (punctuation/ideographs, compatibility ideographs, hangul syllables) are
// counted ~1 token each; everything else keeps the len/4 approximation. Pure-ASCII text
// has zero CJK matches, so the result is unchanged: Math.ceil(len/4).
export function estimateTokens(text) {
  const cjk = (text.match(/[　-鿿豈-﫿가-힯]/g) ?? []).length;
  return Math.ceil((text.length - cjk) / 4) + cjk;
}

/** Extract absolute hrefs from raw HTML, resolved against the page URL. */
export function extractHtmlLinks(html, baseUrl) {
  const links = new Set();
  for (const m of html.matchAll(/<a\b[^>]*\shref\s*=\s*["']([^"'#]+)[^"']*["']/gi)) {
    try { links.add(new URL(m[1], baseUrl).href.split('#')[0]); } catch { /* skip */ }
  }
  return [...links];
}

// Retry policy (2.5.1): 429/503 are transient-by-definition — retry with backoff
// (honoring Retry-After) BEFORE any reachability verdict can stand on them.
// Hard refusals (401/403/404/451) are never retried: repeating them changes nothing
// and their receipts are exactly what the blocked-vs-unreachable verdict needs.
// Per-host circuit breaker: once a host has exhausted the ladder RETRY_BREAKER_LIMIT
// times it keeps answering 429 no matter what — stop sleeping on it (a fully walled
// site would otherwise multiply crawl wall-time by the whole ladder per page).
const RETRYABLE_STATUSES = new Set([429, 503]);
const RETRY_BREAKER_LIMIT = 3;

function retryAfterMs(res, fallbackMs, capMs) {
  const header = res?.headers?.get?.('retry-after');
  const secs = Number(header);
  if (!header || !Number.isFinite(secs) || secs < 0) return fallbackMs;
  return Math.min(secs * 1000, capMs);
}

export function createFetcher({
  timeoutMs = 15000,
  userAgent = 'DiscryScan/2.0',
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  retryDelaysMs = [2000, 6000],
  maxRetryAfterMs = 30000,
} = {}) {
  const hostExhausted = new Map(); // host → count of fetches that ran the full ladder and still got a retryable status

  async function fetchOnce(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        signal: controller.signal,
        redirect: 'follow',
        headers: { 'user-agent': userAgent, accept: 'text/html,application/json,text/plain,*/*' },
      });
      const body = await res.text();
      return { ok: res.ok, status: res.status, body, contentType: res.headers.get('content-type') || '', finalUrl: res.url || url, headers: res.headers };
    } catch (err) {
      return { ok: false, status: 0, body: '', contentType: '', finalUrl: url, error: String(err?.message || err) };
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchRaw(url) {
    let host = '';
    try { host = new URL(url).hostname; } catch { /* fetchOnce reports the bad URL */ }
    const breakerOpen = (hostExhausted.get(host) ?? 0) >= RETRY_BREAKER_LIMIT;

    let res = await fetchOnce(url);
    if (breakerOpen) return stripHeaders(res);
    for (const delayMs of retryDelaysMs) {
      if (!RETRYABLE_STATUSES.has(res.status)) return stripHeaders(res);
      await sleep(retryAfterMs(res, delayMs, maxRetryAfterMs));
      res = await fetchOnce(url);
    }
    if (RETRYABLE_STATUSES.has(res.status)) hostExhausted.set(host, (hostExhausted.get(host) ?? 0) + 1);
    return stripHeaders(res);
  }

  function stripHeaders({ headers, ...rest }) { return rest; }

  return {
    /** Fetch a URL and return plain text (HTML converted). Never throws. */
    async fetchText(url) {
      const raw = await fetchRaw(url);
      if (!raw.ok) return { ok: false, status: raw.status, text: '', contentType: raw.contentType, finalUrl: raw.finalUrl, tokens: 0, links: [] };
      const isHtml = raw.contentType.includes('html') || /^\s*</.test(raw.body);
      const text = isHtml ? htmlToText(raw.body) : raw.body;
      return { ok: true, status: raw.status, text, contentType: raw.contentType, finalUrl: raw.finalUrl, tokens: estimateTokens(text), links: isHtml ? extractHtmlLinks(raw.body, raw.finalUrl) : [] };
    },
    /** Fetch raw body without HTML conversion (for specs, robots.txt, sitemaps). */
    fetchRaw,
  };
}
