import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';

const CONFIG = join(dirname(fileURLToPath(import.meta.url)), '..', 'config', 'tiers.json');
const PRICING_CONFIG = join(dirname(fileURLToPath(import.meta.url)), '..', 'config', 'pricing.json');
// Real npm-global claude — the cmux PATH-searching wrapper fails under bare envs
// (same lesson as run-scan-batch.sh).
export const CLAUDE_BIN = process.env.DISCRY_CLAUDE_BIN || '/path/to/claude';

export class UsageLimitError extends Error {
  constructor(message) { super(message); this.name = 'UsageLimitError'; this.usageLimit = true; }
}

// spec C10 (Task C2): pinned tiers hard-fail on a silent alias re-point instead of just
// recording resolvedModel. Thrown from BOTH provider paths (cli sync + api async) — a
// scan that hits this never writes a score.json (caller does not catch it; it propagates
// out of scan-v2.mjs same as any other uncaught error, aborting the run).
export class ModelDriftError extends Error {
  constructor(message) { super(message); this.name = 'ModelDriftError'; }
}

/** Same-model test used by the drift check below: `resolved` is the same pinned model as
 *  `pin` iff it is an EXACT match, or it is `pin` plus a literal `-` followed by an
 *  8-digit DATE suffix (e.g. "-20260115"). A plain `startsWith(pin)` (or even
 *  `startsWith(pin + '-')`) is too loose — it also accepts a same-prefix DIFFERENT minor
 *  release, e.g. resolved "claude-sonnet-5-5-20260901" starts with pin "claude-sonnet-5-"
 *  too, but "5.5" is a different model than "5", not a dated snapshot of it. Anchoring the
 *  suffix to exactly `\d{8}` after the pin closes that gap. Exported for unit testing. */
export function isSameModel(resolved, pin) {
  if (resolved === pin) return true;
  const escapedPin = pin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escapedPin}-\\d{8}$`).test(resolved);
}

// C5 (spec §6.7): measured cost model as a scanning byproduct. pricing.json is loaded
// lazily + cached (mirrors resolveCliVersion above) so importing this module never
// requires the file to exist unless an anthropic-api cost is actually computed.
let _pricing; // undefined = not yet loaded this process
function loadPricing() {
  if (_pricing !== undefined) return _pricing;
  try {
    _pricing = JSON.parse(readFileSync(PRICING_CONFIG, 'utf8'));
  } catch {
    _pricing = null; // missing/unreadable pricing file -> every cost lookup is null, never a crash
  }
  return _pricing;
}

/** Test-only seam: loadPricing caches once per process; a test that stubs the pricing
 *  file must clear the cache first. Never called from production code. */
export function _resetPricingCacheForTests() { _pricing = undefined; }

/** Looks up the per-MTok rate row for `resolvedModel` in pricing.json. Matching rule
 *  (C5 brief): exact model id, OR the pricing key is the SAME model as resolvedModel
 *  under the C10 isSameModel convention (a dated snapshot of a priced alias, e.g.
 *  "claude-opus-4-8-20260115" for the "claude-opus-4-8" pricing key, uses the alias's
 *  price — this is NOT a generic startsWith prefix match, same anti-pattern isSameModel
 *  already guards against for drift detection). Unknown model -> null (never guess a
 *  price). Exported for unit testing. */
export function findPricingRow(resolvedModel) {
  const pricing = loadPricing();
  if (!pricing || !resolvedModel) return null;
  for (const [key, row] of Object.entries(pricing.perMTokUsd ?? {})) {
    if (isSameModel(resolvedModel, key)) return row;
  }
  return null;
}

/** Computes actual costUsd for one anthropic-api invocation from pricing.json.
 *  cache_creation_input_tokens bills at the cacheWrite5m rate, cache_read_input_tokens
 *  at the cacheRead rate — both distinct from the "in"/"out" per-MTok rates for
 *  ordinary (uncached) tokens, per Anthropic's usage accounting (input_tokens excludes
 *  cache read/creation tokens already). Returns null when the model has no pricing row
 *  (never guess). Exported for unit testing. */
export function computeCostUsd(resolvedModel, { tokensIn = 0, tokensOut = 0, cacheRead = 0, cacheCreation = 0 } = {}) {
  const row = findPricingRow(resolvedModel);
  if (!row) return null;
  const perTok = (n, ratePerMTok) => (n / 1_000_000) * ratePerMTok;
  return perTok(tokensIn, row.in) + perTok(tokensOut, row.out)
    + perTok(cacheRead, row.cacheRead) + perTok(cacheCreation, row.cacheWrite5m);
}

/** Drift rule (deliberately looser than strict equality): a DATED SNAPSHOT of the same
 *  pinned alias is not drift — e.g. cfg.model "claude-opus-4-8" vs a provider-reported
 *  resolvedModel of "claude-opus-4-8-20260115" (isSameModel(resolved, cfg.model)) is the
 *  provider disclosing which snapshot served an alias request, not a re-point. A different
 *  family/major/minor (e.g. resolving to "claude-sonnet-5" for an "opus" pin, OR resolving
 *  to "claude-sonnet-5-5-20260901" for a "claude-sonnet-5" pin — a same-prefix but
 *  DIFFERENT minor release, not a dated snapshot) IS drift. When the provider can't report
 *  a resolved model at all (resolvedModel === null — e.g. the CLI's modelUsage came back
 *  empty), there's nothing to verify: no-drift by default rather than a false hard-fail on
 *  a recording gap. Only runs when cfg.pinned is truthy — unpinned tiers (and any test
 *  fixture that omits `pinned`) never throw here. */
export function checkModelDrift(cfg, resolvedModel) {
  if (!cfg.pinned) return;
  if (resolvedModel == null) return;
  if (isSameModel(resolvedModel, cfg.model)) return;
  throw new ModelDriftError(
    `model drift: tier "${cfg.id}" is pinned to "${cfg.model}" but the provider resolved "${resolvedModel}" — refusing to score (spec C10)`,
  );
}

// CLI provenance capture (spec C10): `claude --version` is process-invariant, so capture
// it ONCE per process rather than once per tier/call. Cached lazily (not at module import
// time) so a test can point DISCRY_CLAUDE_BIN at a stub binary before the first claude-cli
// tier is created and still observe it here — this function re-reads the env var at call
// time rather than trusting the frozen CLAUDE_BIN constant above.
let _cliVersion; // undefined = not yet computed this process
function resolveCliVersion() {
  if (_cliVersion !== undefined) return _cliVersion;
  const bin = process.env.DISCRY_CLAUDE_BIN || CLAUDE_BIN;
  try {
    const res = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 10_000 });
    _cliVersion = (!res.error && res.status === 0 && res.stdout) ? String(res.stdout).trim() : null;
  } catch {
    _cliVersion = null; // failure -> null, never crash the scan over a provenance nicety
  }
  return _cliVersion;
}

/** Test-only seam: resolveCliVersion caches once per process by design, so a test that
 *  needs to observe a second stub binary must clear the cache first. Never called from
 *  production code. */
export function _resetCliVersionCacheForTests() { _cliVersion = undefined; }

const LIMIT_RE = /usage limit|spend limit|rate.?limit|quota|overloaded|too many requests|out of credit/i;

/** Returns 'usage-limit' | 'error'. Only meaningful for failed invocations.
 *  Limit phrases in either stream => usage-limit. Empty-stderr non-zero exit is the
 *  observed subscription-exhaustion signature (2026-07-04 void batch) — but only when
 *  stdout is NOT a parseable CLI result JSON: a structured error like error_max_turns
 *  also exits 1 with empty stderr and must be graded as an ordinary error (2026-07-06).
 *  2.3.3: the MONTHLY spend cap returns structured JSON with subtype "success" but
 *  is_error:true + api_error_status 429 — the structured carve-out routed it to 'error',
 *  so the 2026-07-14 stall burned retries as `failed` instead of halting like the weekly
 *  path. Structured 429s and "spend limit" phrasing are usage-limit. */
export function classifyCliFailure({ status, stdout = '', stderr = '' }) {
  if (status === 0) return 'error'; // only meaningful for failed invocations
  if (LIMIT_RE.test(String(stdout)) || LIMIT_RE.test(String(stderr))) return 'usage-limit';
  let structured = null;
  try { structured = JSON.parse(String(stdout)); } catch { /* not JSON */ }
  if (structured && typeof structured === 'object') {
    if (structured.is_error && structured.api_error_status === 429) return 'usage-limit';
    if (structured.subtype) return 'error';
  }
  if (!String(stderr).trim()) return 'usage-limit';
  return 'error';
}

export function buildClaudeArgs({ model }) {
  // Tools must be disabled: a quiz subject with WebFetch can fetch docs on a closed-book
  // call (defeats contamination control), and a tool attempt burns max-turns into error_max_turns.
  // --strict-mcp-config (2.3.0): --tools '' only disables BUILT-IN tools — ambient MCP
  // servers from the host machine's Claude Code config still load, and one MCP tool attempt
  // (permission-denied under -p) burned the single turn on 39 pilot cells, all sonnet
  // (workstream 3, 2026-07-10). Scans must be hermetic on any machine.
  return ['-p', '--model', model, '--output-format', 'json', '--max-turns', '1', '--tools', '', '--strict-mcp-config'];
}

export function parseClaudeJson(stdout, model = 'unknown') {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`claude-cli(${model}) returned non-JSON stdout: ${String(stdout).slice(0, 200)}`);
  }
  return {
    text: parsed.result ?? '',
    tokensIn: parsed.usage?.input_tokens ?? 0,
    tokensOut: parsed.usage?.output_tokens ?? 0,
    cacheRead: parsed.usage?.cache_read_input_tokens ?? 0,
    cacheCreation: parsed.usage?.cache_creation_input_tokens ?? 0,
    // 2.3.1 telemetry (recording-only): resolvedModel detects a silent alias re-point
    // mid-batch; permissionDenials is the direct tripwire for ambient-tool leaks
    // (workstream 3); cost/duration make burn accounting measured, not estimated.
    // 2.3.2: modelUsage can carry a CLI-internal haiku entry alongside the requested
    // model — pick the DOMINANT entry by total tokens, never keys[0].
    resolvedModel: Object.entries(parsed.modelUsage ?? {}).reduce((best, [id, u]) => {
      const tok = (u?.inputTokens ?? 0) + (u?.outputTokens ?? 0) + (u?.cacheReadInputTokens ?? 0) + (u?.cacheCreationInputTokens ?? 0);
      return tok > best.tok ? { id, tok } : best;
    }, { id: null, tok: -1 }).id,
    numTurns: parsed.num_turns ?? null,
    durationMs: parsed.duration_ms ?? null,
    costUsd: parsed.total_cost_usd ?? null,
    permissionDenials: parsed.permission_denials ?? [],
  };
}

// --- anthropic-api provider (@discry/scan-engine, scanner-phase1 Task 1) ---
// The product's own compute path (Stage B scans) — the CLI/ollama providers above stay
// subscription-only. Single-instrument rule: this is the ONE variation point (createTier),
// quiz.mjs/extract.mjs/scoring.mjs are byte-identical to the harness and never fork on
// provider. Official SDK, streaming, max_tokens >= 16000, no `tools` (contamination
// control — same reason the CLI path passes --tools ''), no sampling params (temperature/
// top_p/top_k — the Opus 4.8 family rejects them on this path).

let _anthropicClient = null;
/** Lazy singleton so importing this module never requires ANTHROPIC_API_KEY unless an
 *  anthropic-api tier is actually invoked (CLI/ollama callers must stay unaffected). */
function anthropicClient() {
  if (!_anthropicClient) _anthropicClient = new Anthropic();
  return _anthropicClient;
}

// quiz.mjs/extract.mjs build one flat prompt string, corpus-first (locked pre-pilot at
// 2.0.0-dev, for KV/prompt-cache reuse + lost-in-the-middle mitigation) — these are the
// literal section markers every builder in this codebase uses to end the corpus block.
// Splitting on them here (not in quiz.mjs/extract.mjs) is what keeps the single-instrument
// rule intact: the prompt text itself never changes, only where the API provider draws
// the cache_control boundary within it.
const CACHE_SPLIT_MARKERS = ['\n\nTASKS (answer each):', '\n\nTASK: ', '\n\nFACTS to extract (key: question):'];

/** Splits a prompt into {corpusBlock, restBlock} at the end of the corpus/documentation
 *  block, or returns null when the prompt carries no corpus (closed-book calls — nothing
 *  worth cache-marking). Exported for unit testing without a live API call. */
export function splitCorpusForCaching(prompt) {
  if (!String(prompt).includes('DOCUMENTATION')) return null;
  let bestIdx = -1;
  for (const marker of CACHE_SPLIT_MARKERS) {
    const idx = prompt.indexOf(marker);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) bestIdx = idx;
  }
  if (bestIdx === -1) return null;
  return { corpusBlock: prompt.slice(0, bestIdx), restBlock: prompt.slice(bestIdx) };
}

/** Pure request-params builder (no network) — exported for unit testing. Never includes
 *  `tools` or sampling params; cache_control breakpoint sits at the end of the corpus
 *  block per splitCorpusForCaching. */
export function buildAnthropicParams({ model, maxTokens, prompt }) {
  const split = splitCorpusForCaching(prompt);
  const content = split
    ? [
        { type: 'text', text: split.corpusBlock, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: split.restBlock },
      ]
    : prompt;
  return { model, max_tokens: maxTokens, messages: [{ role: 'user', content }] };
}

/** Maps an SDK finalMessage to the same normalized shape parseClaudeJson returns, so
 *  quiz.mjs/artifacts.mjs telemetry accumulation is provider-blind. Exported for unit
 *  testing with a fake message object (no live call). */
export function parseAnthropicMessage(message) {
  return {
    text: (message?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join(''),
    tokensIn: message?.usage?.input_tokens ?? 0,
    tokensOut: message?.usage?.output_tokens ?? 0,
    cacheRead: message?.usage?.cache_read_input_tokens ?? 0,
    cacheCreation: message?.usage?.cache_creation_input_tokens ?? 0,
    resolvedModel: message?.model ?? null,
    numTurns: null, // single-turn API path — no CLI-style turn accounting
    durationMs: null, // caller (invokeAsync) fills this in from wall-clock timing
    costUsd: null, // recording-only field; not computed here (no reliable pricing table)
    permissionDenials: [], // no tools are ever sent on this path
  };
}

// Ollama's DEFAULT context window silently truncates prompts at 4-8k tokens; the quiz
// prompt embeds a ~60k-token corpus, so num_ctx MUST be pinned or floor measurement is
// meaningless. Exported for unit testing.
export function buildOllamaBody(cfg, prompt) {
  return JSON.stringify({
    model: cfg.model,
    stream: false,
    options: { temperature: 0, num_ctx: cfg.numCtx ?? 65536 },
    messages: [{ role: 'user', content: prompt }],
  });
}

// Tool definitions for the tool-assisted condition (spec §6.6): fixed, engine-owned.
// The runner supplies the callbacks (cfg.tools.fetch_page / cfg.tools.search_docs);
// the engine only ever knows these two names + schemas.
const TOOL_ASSISTED_TOOLS = [
  { name: 'fetch_page', description: 'Fetch a documentation page by URL', input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  { name: 'search_docs', description: 'Search the documentation site', input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
];

/** Runs the multi-turn tool-use loop for the anthropic-api tool-assisted condition
 *  (spec §6.6). Streams per turn via the same client.messages.stream(...).finalMessage()
 *  seam the standard path uses (cfg.client DI works identically here). Caps at
 *  `cfg.maxToolTurns ?? 10` turns; if the model still wants a tool at the cap, the loop
 *  stops without executing that tool call and returns `toolLimitHit: true`. Usage/cost
 *  accumulate across every turn actually made; `toolTranscript` records one entry per
 *  tool call (not per turn — a turn may request multiple tools). A tool callback that
 *  throws is folded into an `is_error` tool_result rather than aborting the loop — only
 *  the API call itself (network/infra failure) is an abort (UsageLimitError, same as the
 *  standard path). Exported for unit testing. */
export async function runToolAssistedLoop({ cfg, prompt, maxTokens }) {
  const started = Date.now();
  const maxTurns = cfg.maxToolTurns ?? 10;
  const client = cfg.client ?? anthropicClient();
  const baseParams = buildAnthropicParams({ model: cfg.model, maxTokens, prompt });
  const messages = [...baseParams.messages];
  const toolTranscript = [];
  let tokensIn = 0, tokensOut = 0, cacheRead = 0, cacheCreation = 0, costUsd = null, resolvedModel = null;
  let numTurns = 0, toolLimitHit = false, finalMessage = null;

  for (let turn = 1; turn <= maxTurns; turn++) {
    const params = { model: cfg.model, max_tokens: maxTokens, messages, tools: TOOL_ASSISTED_TOOLS };
    let message;
    try {
      const stream = client.messages.stream(params);
      message = await stream.finalMessage();
    } catch (err) {
      // Same infra-abort contract as the standard path: a dead call is never graded.
      const status = err?.status ?? 'network';
      throw new UsageLimitError(`anthropic-api(${cfg.model}) infra abort (status ${status}): ${err?.message ?? err}`);
    }
    numTurns = turn;
    const u = message?.usage ?? {};
    tokensIn += u.input_tokens ?? 0;
    tokensOut += u.output_tokens ?? 0;
    cacheRead += u.cache_read_input_tokens ?? 0;
    cacheCreation += u.cache_creation_input_tokens ?? 0;
    if (message?.model != null) resolvedModel = message.model;
    // D1 review: resolvedModel is overwritten every turn, so a drift check performed only
    // once after the loop exits sees the LAST turn's model — drift on an EARLIER turn that
    // "self-corrects" by the final turn would silently pass. Check every turn's response as
    // it arrives; ModelDriftError thrown here is outside the try/catch above (which only
    // wraps the stream() call itself), so it propagates uncaught rather than being folded
    // into a UsageLimitError.
    checkModelDrift(cfg, message?.model ?? null);
    const turnCost = computeCostUsd(message?.model, {
      tokensIn: u.input_tokens ?? 0, tokensOut: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0, cacheCreation: u.cache_creation_input_tokens ?? 0,
    });
    if (turnCost != null) costUsd = (costUsd ?? 0) + turnCost;

    const toolUseBlocks = (message?.content ?? []).filter((b) => b.type === 'tool_use');
    if (message?.stop_reason !== 'tool_use' || toolUseBlocks.length === 0) {
      finalMessage = message;
      break;
    }
    if (turn === maxTurns) {
      // Cap reached while the model still wants a tool — stop without executing it.
      toolLimitHit = true;
      finalMessage = message;
      break;
    }
    messages.push({ role: 'assistant', content: message.content });
    const toolResults = [];
    for (const block of toolUseBlocks) {
      const callStarted = Date.now();
      let resultText, isError = false;
      try {
        const result = await cfg.tools[block.name](block.input);
        resultText = typeof result === 'string' ? result : JSON.stringify(result);
      } catch (err) {
        isError = true;
        resultText = String(err?.message ?? err);
      }
      toolTranscript.push({
        turn, name: block.name, input: block.input,
        resultBytes: Buffer.byteLength(resultText ?? ''), durationMs: Date.now() - callStarted,
      });
      toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: resultText, ...(isError ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: toolResults });
  }

  const text = (finalMessage?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  return {
    text, tokensIn, tokensOut, cacheRead, cacheCreation, resolvedModel,
    numTurns, durationMs: Date.now() - started, costUsd, permissionDenials: [],
    toolTranscript, toolLimitHit,
  };
}

export function createTier(cfg) {
  if (cfg.provider === 'claude-cli') {
    return {
      ...cfg,
      // spec C10: CLI arm provenance. cliVersion is process-invariant (captured once, see
      // resolveCliVersion above). systemPromptHash is a field the current Claude Code CLI
      // JSON output does not expose — present-but-null, documented as "recorded-not-
      // pinnable" rather than omitted, so downstream consumers don't have to special-case
      // a missing key.
      cliVersion: resolveCliVersion(),
      systemPromptHash: null, // recorded-not-pinnable: CC's --output-format json carries no system-prompt digest
      invoke(prompt) {
        const res = spawnSync(CLAUDE_BIN, buildClaudeArgs(cfg), {
          input: prompt, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 300_000,
        });
        if (res.error) throw new Error(`claude-cli(${cfg.model}) spawn error: ${res.error.message}${res.error.code ? ` (${res.error.code})` : ''}`);
        if (res.signal) throw new Error(`claude-cli(${cfg.model}) killed by signal ${res.signal} (likely timeout)`);
        if (res.status !== 0) {
          const detail = `stderr: ${(res.stderr || '').slice(0, 300)} | stdout: ${(res.stdout || '').slice(0, 300)}`;
          if (classifyCliFailure(res) === 'usage-limit')
            throw new UsageLimitError(`claude-cli(${cfg.model}) usage-limit signature (exit ${res.status}) — ${detail}`);
          throw new Error(`claude-cli(${cfg.model}) exited ${res.status}: ${detail}`);
        }
        const result = parseClaudeJson(res.stdout, cfg.model);
        checkModelDrift(cfg, result.resolvedModel);
        return result;
      },
    };
  }
  if (cfg.provider === 'ollama') {
    return {
      ...cfg,
      async invokeAsync(prompt) {
        // node:http, NOT fetch: undici's global dispatcher enforces a 300s headersTimeout,
        // and a 55k-token prompt eval on local 7-8B models takes longer than that.
        const attempt = () => new Promise((resolve, reject) => {
          const req = http.request(`${cfg.endpoint}/api/chat`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
          }, (res) => {
            let buf = '';
            res.on('data', (c) => { buf += c; });
            res.on('end', () => {
              if (res.statusCode !== 200) return reject(new Error(`ollama(${cfg.model}) HTTP ${res.statusCode}: ${buf.slice(0, 300)}`));
              try { resolve(JSON.parse(buf)); } catch { reject(new Error(`ollama(${cfg.model}) non-JSON response: ${buf.slice(0, 200)}`)); }
            });
          });
          req.on('error', (e) => { const err = new Error(`ollama(${cfg.model}) request error: ${e.message}`); err.socketLevel = true; reject(err); });
          req.setTimeout(0);
          req.end(buildOllamaBody(cfg, prompt));
        });
        // One retry on socket-level errors only: Ollama.app auto-update (ShipIt) can restart
        // the server mid-request, killing in-flight prompt evals during multi-hour runs.
        let data;
        try {
          data = await attempt();
        } catch (err) {
          if (!err.socketLevel) throw err;
          console.error(`[tiers] ${err.message} — retrying once in 20s (server may be restarting)`);
          await new Promise((r) => setTimeout(r, 20_000));
          data = await attempt();
        }
        return { text: data.message?.content ?? '', tokensIn: data.prompt_eval_count ?? 0, tokensOut: data.eval_count ?? 0 };
      },
      invoke(prompt) {
        // Sync facade for the runner; ollama rung is disabled by default until the cron machine exists.
        throw new Error('ollama provider requires invokeAsync');
      },
    };
  }
  if (cfg.provider === 'anthropic-api') {
    const maxTokens = cfg.maxTokens ?? 16000;
    if (maxTokens < 16000) throw new Error(`anthropic-api tier "${cfg.id}" must set maxTokens >= 16000, got ${maxTokens}`);
    return {
      ...cfg,
      maxTokens,
      async invokeAsync(prompt) {
        // D1 (spec §6.6/§7.1): tool-assisted condition — a live-docs multi-turn loop
        // instead of a single-turn in-context call. The ENGINE owns the loop; the RUNNER
        // (study harness, Track D2/D3) supplies cfg.tools' implementations — this keeps
        // the engine environment-blind (no fetch/search logic lives here). The STANDARD
        // path below this branch is byte-identical to 2.5.1: it never sees a `tools` key.
        if (cfg.toolAssisted) {
          if (typeof cfg.tools?.fetch_page !== 'function' || typeof cfg.tools?.search_docs !== 'function') {
            throw new Error(`anthropic-api tier "${cfg.id}" is toolAssisted but cfg.tools.fetch_page/search_docs are not both functions`);
          }
          const out = await runToolAssistedLoop({ cfg, prompt, maxTokens });
          checkModelDrift(cfg, out.resolvedModel);
          return out;
        }
        const params = buildAnthropicParams({ model: cfg.model, maxTokens, prompt });
        const started = Date.now();
        let message;
        try {
          // cfg.client is a test/DI seam (fake client with a messages.stream() method);
          // production tiers always fall through to the lazy real-SDK singleton.
          const client = cfg.client ?? anthropicClient();
          const stream = client.messages.stream(params);
          message = await stream.finalMessage();
        } catch (err) {
          // 429/529/failed call -> aborted-infra, never grade a dead call (scanner-fixgen
          // spec §4.2, plan3 Task 1, stage-b-guardrails-signoff.md §A7). Unlike the CLI
          // path there is no legitimate "ordinary" content-level failure here (no tools,
          // single turn) — every thrown error from this call is infra, full stop. Reusing
          // UsageLimitError means quiz.mjs's existing `if (err.usageLimit) throw err;`
          // already halts scoring for this path with zero changes to quiz.mjs.
          const status = err?.status ?? 'network';
          throw new UsageLimitError(`anthropic-api(${cfg.model}) infra abort (status ${status}): ${err?.message ?? err}`);
        }
        const parsed = { ...parseAnthropicMessage(message), durationMs: Date.now() - started };
        // C5 (spec §6.7): the anthropic-api path is the one provider with real per-call
        // pricing — compute costUsd from pricing.json keyed on the RESOLVED model (the
        // model that actually served the request), not the pinned cfg.model, so a dated
        // snapshot prices at its alias's rate. CLI/ollama providers never call this.
        const out = { ...parsed, costUsd: computeCostUsd(parsed.resolvedModel, parsed) };
        checkModelDrift(cfg, out.resolvedModel);
        return out;
      },
      invoke() {
        throw new Error('anthropic-api provider requires invokeAsync');
      },
    };
  }
  throw new Error(`unsupported provider: ${cfg.provider}`);
}

export function loadTiers({ ids = null } = {}) {
  const { tiers } = JSON.parse(readFileSync(CONFIG, 'utf8'));
  const selected = ids ? tiers.filter((t) => ids.includes(t.id)) : tiers.filter((t) => t.enabled !== false);
  return selected.map(createTier);
}
