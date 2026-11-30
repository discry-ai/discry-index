import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const BANKS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'taskbanks');
const TYPES = new Set(['factual', 'request', 'trap']);

// Per-target docs paradigm (2.5.0, R11 item 5): banks are REST-flavored; graphql targets
// get misfitting universal facts reworded via the overlay below. Real paradigm scoring
// (surface dimension) is v3 — this tag + overlay is the documented-limitation bridge.
export const PARADIGMS = new Set(['rest', 'graphql', 'mcp-first']);

export function validateTaskBank(bank) {
  const errors = [];
  if (!bank?.category) errors.push('missing category');
  if (!bank?.taskBankVersion) errors.push('missing taskBankVersion');
  const ids = new Set();
  for (const t of bank?.tasks || []) {
    const label = t.id || '(no id)';
    if (!t.id) errors.push('task missing id');
    if (ids.has(t.id)) errors.push(`duplicate task id ${label}`);
    ids.add(t.id);
    if (!TYPES.has(t.type)) errors.push(`${label}: invalid type ${t.type}`);
    if (!t.capability) errors.push(`${label}: missing capability`);
    if (!t.prompt) errors.push(`${label}: missing prompt`);
    if (t.type === 'factual' && !t.factKey) errors.push(`${label}: factual task missing factKey`);
    // F5-general (1.2.0): a presupposes tag marks a feature-presupposing factual; the
    // applicability gate needs evidence terms to check the corpus against.
    if (t.presupposes !== undefined) {
      if (t.type !== 'factual') errors.push(`${label}: presupposes is only valid on factual tasks`);
      if (!Array.isArray(t.presupposesEvidence) || t.presupposesEvidence.length === 0 || !t.presupposesEvidence.every((e) => typeof e === 'string' && e.trim()))
        errors.push(`${label}: presupposes requires a non-empty presupposesEvidence string array`);
    }
  }
  if ((bank?.tasks || []).length === 0) errors.push('no tasks');
  return errors;
}

export const UNIVERSAL_FACT_KEYS = ['authHeader', 'authScheme', 'rateLimit429Action', 'paginationMechanism', 'errorFormat', 'baseUrl'];

export function lintTaskBank(bank) {
  const errors = [];
  const tasks = bank?.tasks || [];
  const byType = (ty) => tasks.filter((t) => t.type === ty);
  if (tasks.length < 15 || tasks.length > 20) errors.push(`task count ${tasks.length} outside 15–20`);
  const factKeys = new Set(byType('factual').map((t) => t.factKey));
  for (const k of UNIVERSAL_FACT_KEYS) if (!factKeys.has(k)) errors.push(`missing universal factKey ${k}`);
  const [nf, nr, nt] = [byType('factual').length, byType('request').length, byType('trap').length];
  if (nf < 7 || nf > 9) errors.push(`factual count ${nf} outside 7–9`);
  if (nr < 5 || nr > 8) errors.push(`request count ${nr} outside 5–8`);
  if (nt < 2 || nt > 4) errors.push(`trap count ${nt} outside 2–4`);
  return errors;
}

/** GraphQL (etc.) universal-fact overlay (1.2.0, R11 item 5): reword misfitting
 *  universal-fact prompts by factKey for a paradigm-tagged target. Applied at LOAD time
 *  so extraction, open-book quiz, and closed-book control all see the same wording. */
export function applyParadigmOverlay(bank, paradigm, overlays) {
  const overlay = overlays?.[paradigm];
  if (!overlay) return bank;
  return {
    ...bank,
    tasks: bank.tasks.map((t) =>
      t.type === 'factual' && overlay[t.factKey]?.prompt ? { ...t, prompt: overlay[t.factKey].prompt } : t),
  };
}

export function loadTaskBank(category, { paradigm = 'rest' } = {}) {
  const raw = JSON.parse(readFileSync(join(BANKS_DIR, `${category}.json`), 'utf8'));
  const errors = validateTaskBank(raw);
  if (errors.length) throw new Error(`task bank ${category} invalid: ${errors.join('; ')}`);
  if (!PARADIGMS.has(paradigm)) throw new Error(`unknown paradigm ${paradigm}`);
  if (paradigm === 'rest') return raw;
  const overlays = JSON.parse(readFileSync(join(BANKS_DIR, 'paradigm-overlays.json'), 'utf8'));
  return applyParadigmOverlay(raw, paradigm, overlays);
}
