// Draws the README figures from data/index-v2.json into .github/readme/.
// Run after every data refresh: node scripts/readme-figures.mjs (Node 22, no dependencies).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const index = JSON.parse(readFileSync(new URL('../data/index-v2.json', import.meta.url), 'utf8'));
const outDir = new URL('../.github/readme/', import.meta.url);
mkdirSync(outDir, { recursive: true });

// Site palette (discry-web/styles/tokens.css). The band ramp is ordinal, top band brightest.
const C = { void: '#0A0B14', panel: '#13152A', rule: '#1C1F3A', haze: '#F4ECD8', dim: '#A9A49A', signal: '#FFB23E', cold: '#5A6B8C' };
const BAND = { T5: '#FFC24A', T4: '#E8B06A', T3: '#C98E6E', T2: '#8A7E8E', T1: '#56698F' };
const SANS = "system-ui, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif";
const SERIF = "'Iowan Old Style', 'Palatino Linotype', Georgia, serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const fmt = (n) => (Math.round(n * 10) / 10).toString();
const text = (x, y, s, { size = 13, fill = C.haze, font = SANS, anchor = 'start', weight = 400, opacity = 1 } = {}) =>
  `<text x="${x}" y="${y}" font-family="${font}" font-size="${size}" font-weight="${weight}" fill="${fill}" fill-opacity="${opacity}" text-anchor="${anchor}">${esc(s)}</text>`;
const frame = (w, h, body, label) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}">
<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="14" fill="${C.void}" stroke="${C.rule}"/>
${body}
</svg>\n`;

const scored = index.apis.filter((a) => a.status === 'scored');
const bands = [...index.labelScheme.bands].sort((a, b) => a.min - b.min); // T1 → T5
const bandOf = (score) => [...bands].reverse().find((b) => score >= b.min);

// 1. Score distribution: 5-point bins, coloured by band. Band edges sit on bin edges.
function distribution() {
  const W = 880, H = 400, L = 56, R = 32, top = 150, base = 330;
  const lo = 20, hi = 100, step = 5;
  const x = (v) => L + ((v - lo) / (hi - lo)) * (W - L - R);
  const bins = [];
  for (let b = lo; b < hi; b += step) bins.push({ b, n: scored.filter((a) => a.scores.overall >= b && a.scores.overall < b + step).length });
  const below = scored.filter((a) => a.scores.overall < lo).length;
  if (below) bins[0].n += below;
  const maxN = Math.max(...bins.map((d) => d.n));
  const y = (n) => base - (n / maxN) * (base - top);
  const parts = [];
  parts.push(text(32, 46, `How well can agents read an API's docs?`, { size: 22, font: SERIF }));
  parts.push(text(32, 72, `Discry Score (0–100) for ${scored.length} public APIs. Each bar counts the APIs in a 5-point range.`, { size: 13, fill: C.dim }));
  // band labels above their span
  for (const band of bands) {
    const next = bands.find((b) => b.min > band.min);
    const x0 = x(Math.max(band.min, lo)), x1 = x(next ? next.min : hi);
    const n = scored.filter((a) => a.scores.bandId === band.bandId).length;
    parts.push(`<rect x="${x0 + 2}" y="104" width="${x1 - x0 - 4}" height="3" rx="1.5" fill="${BAND[band.bandId]}"/>`);
    parts.push(text((x0 + x1) / 2, 126, band.name, { size: 13, anchor: 'middle', weight: 600 }));
    parts.push(text((x0 + x1) / 2, 142, `${n} APIs`, { size: 11, anchor: 'middle', fill: C.dim, font: MONO }));
  }
  for (const d of bins) {
    if (!d.n) continue;
    const bw = x(d.b + step) - x(d.b) - 2; // 2px gap between bars
    const h = base - y(d.n);
    const r = Math.min(4, h / 2);
    const x0 = x(d.b) + 1, y0 = y(d.n);
    parts.push(`<path d="M${x0},${base}V${y0 + r}Q${x0},${y0} ${x0 + r},${y0}H${x0 + bw - r}Q${x0 + bw},${y0} ${x0 + bw},${y0 + r}V${base}Z" fill="${BAND[bandOf(d.b).bandId]}"><title>${d.b}–${d.b + step}: ${d.n} APIs</title></path>`);
  }
  const med = median(scored.map((a) => a.scores.overall));
  parts.push(`<line x1="${x(med)}" x2="${x(med)}" y1="${top - 4}" y2="${base}" stroke="${C.haze}" stroke-width="1.5" stroke-dasharray="3 3"/>`);
  parts.push(text(x(med) - 6, top + 8, `median ${fmt(med)}`, { size: 11, anchor: 'end', font: MONO }));
  parts.push(`<line x1="${L}" x2="${W - R}" y1="${base}" y2="${base}" stroke="${C.cold}"/>`);
  for (let t = lo; t <= hi; t += 10) parts.push(text(x(t), base + 20, t, { size: 11, anchor: 'middle', fill: C.dim, font: MONO }));
  const top1 = [...scored].sort((a, b) => b.scores.overall - a.scores.overall)[0];
  parts.push(text(W - R, base + 48, `Highest: ${top1.name} ${fmt(top1.scores.overall)}  ·  data/index-v2.json, instrument ${top1.provenance.harnessVersion}`, { size: 11, anchor: 'end', fill: C.dim }));
  return frame(W, H, parts.join('\n'), `Histogram of Discry Scores for ${scored.length} APIs; median ${fmt(med)}`);
}

// 2. Agent-facing files: how many APIs publish each one, and the median score with and without it.
function signals() {
  const defs = [
    ['robotsTxt', 'robots.txt'], ['llmsTxt', 'llms.txt'], ['sitemap', 'sitemap.xml'], ['llmsFullTxt', 'llms-full.txt'],
    ['openApiSpec', 'OpenAPI spec'], ['mcpRegistry', 'MCP Registry listing'], ['wellKnownMcp', '/.well-known MCP'], ['agentsMd', 'AGENTS.md'],
  ];
  const rows = defs.map(([k, label]) => {
    const yes = scored.filter((a) => a.report.signals[k]), no = scored.filter((a) => !a.report.signals[k]);
    return { label, share: yes.length / scored.length, n: yes.length, withM: median(yes.map((a) => a.scores.overall)), withoutM: median(no.map((a) => a.scores.overall)) };
  }).sort((a, b) => b.share - a.share);
  const W = 880, rowH = 34, top = 136, H = top + rows.length * rowH + 74;
  const shareX = 220, shareW = 180, dX0 = 470, dX1 = W - 40, sLo = 50, sHi = 80;
  const sx = (v) => dX0 + ((v - sLo) / (sHi - sLo)) * (dX1 - dX0);
  const p = [];
  p.push(text(32, 46, 'What the docs agents read best have in common', { size: 22, font: SERIF }));
  p.push(text(32, 72, `Share of the ${scored.length} scored APIs that publish each agent-facing file, and their median Discry Score with and without it.`, { size: 13, fill: C.dim }));
  p.push(text(shareX, top - 22, 'APIs that publish it', { size: 11, fill: C.dim }));
  p.push(text(dX0, top - 22, 'Median score', { size: 11, fill: C.dim }));
  p.push(`<circle cx="${dX0 + 96}" cy="${top - 26}" r="5" fill="${C.cold}"/>` + text(dX0 + 106, top - 22, 'without', { size: 11, fill: C.dim }));
  p.push(`<circle cx="${dX0 + 166}" cy="${top - 26}" r="5" fill="${C.signal}"/>` + text(dX0 + 176, top - 22, 'with', { size: 11, fill: C.dim }));
  for (let t = sLo; t <= sHi; t += 10) {
    p.push(`<line x1="${sx(t)}" x2="${sx(t)}" y1="${top - 8}" y2="${top + rows.length * rowH - 8}" stroke="${C.rule}"/>`);
    p.push(text(sx(t), top + rows.length * rowH + 10, t, { size: 11, anchor: 'middle', fill: C.dim, font: MONO }));
  }
  rows.forEach((r, i) => {
    const cy = top + i * rowH + 8;
    p.push(text(32, cy + 4, r.label, { size: 13, font: MONO }));
    p.push(`<rect x="${shareX}" y="${cy - 5}" width="${shareW}" height="10" rx="5" fill="${C.panel}"/>`);
    p.push(`<rect x="${shareX}" y="${cy - 5}" width="${Math.max(10, shareW * r.share)}" height="10" rx="5" fill="${C.haze}" fill-opacity="0.85"/>`);
    p.push(text(shareX + shareW + 10, cy + 4, `${Math.round(r.share * 100)}%`, { size: 12, font: MONO }));
    p.push(`<line x1="${sx(r.withoutM)}" x2="${sx(r.withM)}" y1="${cy}" y2="${cy}" stroke="${C.dim}" stroke-opacity="0.5" stroke-width="2"/>`);
    p.push(`<circle cx="${sx(r.withoutM)}" cy="${cy}" r="5" fill="${C.cold}" stroke="${C.void}" stroke-width="2"><title>without: ${fmt(r.withoutM)}</title></circle>`);
    p.push(`<circle cx="${sx(r.withM)}" cy="${cy}" r="5" fill="${C.signal}" stroke="${C.void}" stroke-width="2"><title>with: ${fmt(r.withM)} (n=${r.n})</title></circle>`);
    if (r.n < 40) p.push(text(sx(Math.max(r.withM, r.withoutM)) + 12, cy + 4, `n=${r.n}`, { size: 11, fill: C.dim, font: MONO }));
  });
  p.push(text(32, H - 22, 'Discovery checks feed the score, so part of each gap is by construction. A comparison across the Index, not a controlled test.', { size: 11, fill: C.dim }));
  return frame(W, H, p.join('\n'), 'Adoption of agent-facing files and median Discry Score with and without each');
}

// 3. How a score is made. Static diagram.
function howItWorks() {
  const W = 880, H = 316;
  const box = (x, y, w, h, title, lines, accent) =>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="${C.panel}" stroke="${accent ? C.signal : C.rule}" stroke-opacity="${accent ? 0.7 : 1}"/>` +
    text(x + 16, y + 26, title, { size: 14, weight: 600 }) +
    lines.map((l, i) => text(x + 16, y + 48 + i * 18, l, { size: 12, fill: C.dim })).join('');
  const arrow = (x1, y1, x2, y2) => `<path d="M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2 - 6},${y2}" fill="none" stroke="${C.cold}" stroke-width="1.5"/><path d="M${x2 - 8},${y2 - 4} L${x2},${y2} L${x2 - 8},${y2 + 4}" fill="none" stroke="${C.cold}" stroke-width="1.5"/>`;
  const p = [];
  p.push(text(32, 44, 'How a score is made', { size: 22, font: SERIF }));
  p.push(box(32, 110, 180, 92, 'Public docs', ['Fetched the plain way', 'agents arrive: HTTP,', 'no JavaScript']));
  p.push(box(282, 66, 290, 82, 'Discovery', ['Can an agent find a machine-readable', 'version? llms.txt, OpenAPI, sitemap…']));
  p.push(box(282, 166, 290, 116, 'Comprehension', ['Models answer tasks from the fetched', 'docs. A pass needs the right answer', 'and a word-for-word quote. Graded', 'mechanically.']));
  p.push(box(642, 110, 206, 92, 'Discry Score', ['0–100, always shown as', 'Discovery + Comprehension,', 'with band + capability floor'], true));
  p.push(arrow(212, 156, 282, 107), arrow(212, 156, 282, 224), arrow(572, 107, 642, 156), arrow(572, 224, 642, 156));
  return frame(W, H, p.join('\n'), 'Diagram: public docs feed Discovery and Comprehension, which combine into the Discry Score');
}

writeFileSync(new URL('score-distribution.svg', outDir), distribution());
writeFileSync(new URL('agent-files.svg', outDir), signals());
writeFileSync(new URL('how-a-score-works.svg', outDir), howItWorks());
console.log('wrote .github/readme/{score-distribution,agent-files,how-a-score-works}.svg');
