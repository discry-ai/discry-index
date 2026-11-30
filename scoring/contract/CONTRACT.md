# ScanReport Contract (v0.1)

The single interface between the Scanner and the Fix Generator, and the only scan-result
shape the website consumes. Spec: `docs/superpowers/specs/2026-07-06-discry-scanner-fixgen-design.md` §3.

- **Wire format:** `scan-report.schema.json` (documentation-grade JSON Schema).
- **Enforcement:** `validate.mjs` — zero-dep validator carrying the cross-field rules below.
  Anything that produces or consumes a ScanReport runs `validateScanReport()` in its tests.
- **Producer:** `../../scripts/derive-scan-report.mjs` — a pure derivation from the four v2
  artifacts (`score.json`, `traces.json`, `ground-truth.json`, `corpus-manifest.json`).
  It adds no judgment; it normalizes failure evidence into addressable signals.

## Rules (normative)

1. **Traceability.** Every fixable carries `signalIds` that exist in `signals`; every
   item-scope signal carries `refs` back into a raw artifact (checkId / taskId / factKey /
   capability / url). Corpus-scope sources (`scan-gate`, `corpus-flag`, `extraction-drop`)
   may carry empty refs — they trace to the corpus via `meta.corpusHash`. A fix that can't
   be explained as "task X failed because Y" is invalid.
2. **Null-safety over fake precision.** `status: insufficient-coverage` ⇒ `overall`,
   `grade`, `comprehension` are null, at least one `scan-gate` signal explains why, and
   only `crawlability` fixables are allowed. The product never renders a grade from a
   starved corpus.
3. **Pre-lock suppression.** `meta.preLock: true` (any `-dev` harnessVersion, or grade
   bands not yet locked at Task 16) ⇒ `grade` is null and `errorBars` is null. Product
   layers must not display grades while `preLock` is set.
4. **Error bars are inherited, never invented.** `score.errorBars` may only cite the
   published Index sample (`source: "index-sample"`).
5. **`expectedEffect` closes the loop.** A re-scan at the same `harnessVersion` diffs
   against `verification.baselineScanId` and marks each fixable
   `verified | not-yet | regressed`. Cross-version diffs are not comparable — never mix.
6. **Environment is part of the instrument.** `meta.environment` (`cli` | `api`) is a
   stamp, not metadata: scores from different environments are not comparable until the
   spec §5.4 equivalence probe passes.
7. **Signal sources are a closed enum** (v0.1): `discovery-check`, `factual-fail`,
   `request-fail`, `request-inapplicable`, `trap-fabrication`, `corpus-flag`,
   `extraction-drop`, `contamination-flag`, `scan-gate`. New sources require a
   contractVersion bump.

## Signal derivation map (informative — mirrors derive-scan-report.mjs)

| Raw artifact evidence | Signal source | refs |
|---|---|---|
| `score.discovery.checks[id]` fail/partial | `discovery-check` | checkId (+ url) |
| Trace factual fail, detail `no ground truth for factKey X` | `factual-fail` (extraction gap) | taskId, factKey |
| Trace factual fail, wrong answer | `factual-fail` (comprehension miss) | taskId, factKey |
| Trace request fail (applicable but wrong path/auth/params) | `request-fail` | taskId, capability |
| Bank request task absent from applicable set, capability unusable in GT | `request-inapplicable` | capability, taskId |
| Trace trap fail (fabricated call) | `trap-fabrication` | taskId, capability |
| Manifest `truncatedPage`, `corpusTruncated`, oversize skips | `corpus-flag` | url |
| `score.groundTruth.droppedExtractions > 0` | `extraction-drop` | — (count in evidence) |
| `score.accuracy.contaminationSuspect[]` | `contamination-flag` | taskId |
| `status insufficient-coverage` (any reason) | `scan-gate` | — (reason in evidence) |

## Versioning

`contractVersion` is independent of `harnessVersion`. Additive optional fields → patch
consumer updates; enum changes or required-field changes → minor bump + coordinated
producer/consumer release. The website vendors the version it supports and rejects
reports with an unknown major/minor.
