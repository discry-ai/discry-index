# Discry Task Bank Holdout & Publication Policy

This document governs what is public, what is held out permanently, and how contamination is
detected and remediated, for the Discry Score instrument's task banks (`packages/scan-engine/taskbanks/*.json`,
198 tasks across 11 categories, locked at task-bank version `1.3.0`). It is the authoritative
reference for `scoring/holdout/partition.json` and for every downstream publication step (redaction,
open-benchmark release / "track 2").

## 1. What is public

- **Methodology.** The full scoring methodology, formulas, and grading rubric — how a task's answer
  is judged, how per-task scores roll into a category score and a Discry Score, tier/band cutoffs.
- **Schemas.** Task-bank schema (`{id, type, capability, factKey?, prompt, …}`), the ScanReport
  contract, and any other structural JSON schema needed to understand how the instrument works.
- **Dataset scores.** Per-API Discry Scores and category breakdowns for the scanned corpus (the
  product-facing output — Directory, State of Agent-Readiness report).
- **The public-dev task bank.** The task ids listed under `partition.json`'s `publicDev`, with **full
  prompt text extracted at release time** into a standalone public artifact. The task-bank *files*
  themselves (`packages/scan-engine/taskbanks/*.json`) are never published wholesale — only the
  redacted/extracted publicDev subset is. This lets third parties see exactly what a task looks like
  (one factual, one request, one trap per category, at minimum) and reproduce grading against it,
  without exposing the exam.
- **Grading logic.** The deterministic grading code path (citation-grounded pass/fail logic), so
  results are auditable and third parties can verify a claimed score is reachable by the stated rules.
- **Redacted traces**, per Task 2 — scan transcripts with heldOut prompts/answers stripped, so
  behavior can be inspected without leaking exam content.

## 2. What is held out, permanently

- **`heldOut` task ids' prompts.** The majority of every task type in every category (see partition
  rule below) never appears in any public artifact, in full or in part.
- **Task-selection logic per scan.** Which held-out tasks (and how many) are drawn for a given scan
  run, and any sampling/weighting logic behind that draw.
- **The rotation schedule.** When and how held-out tasks are swapped for an instrument edition bump
  (see §4) — publishing the schedule itself would let contamination be timed around it.
- **`ground-truth.json` accept-sets and citation quotes.** The internal grading artifacts (accepted
  answer strings, verbatim citation quotes used to verify factual/request answers) are grading
  infrastructure, not benchmark content, and are never included in any public dataset release,
  including the public-dev bank's grading data — the public-dev bank ships prompts, not answer keys.

### Partition rule (enforced by `scoring/holdout/partition.test.mjs`)

Per category: `publicDev` holds 5–7 tasks, at least one of each type (`factual`, `request`, `trap`),
and never more than `floor(totalOfType / 2)` of any type — i.e. `publicDev` never holds a majority of
any task type. Given the current bank shape (8 factual / 7 request / 3 trap per category), this
resolves to exactly 2 factual + 2 request + 1 trap = 5 public tasks per category, 13 held out. One of
the two public factual picks always carries a `factKey` from `UNIVERSAL_FACT_KEYS` (`authHeader`,
`authScheme`, `rateLimit429Action`, `paginationMechanism`, `errorFormat`, `baseUrl`) so the public
bank demonstrates the cross-API-shape questions every scan asks; the other factual pick is
category-specific, to show domain depth. The trap pick favors the most pedagogically *ordinary*
nonexistent-feature presupposition in that category's set — the two other traps per category, which
tend to reveal subtler or more novel construction techniques (crossing account/security boundaries,
chaining an unusual side-effect), stay held out.

## 3. Canary protocol

Every task bank carries a `_canary` string — a token that has no
legitimate reason to appear in a model's output unless the model was trained on (or otherwise
ingested) the task-bank file itself. `scripts/canary-detector.mjs` scans scan transcripts and model
outputs for these tokens. A canary hit is treated as **contamination evidence**: the affected bank is
flagged and rotated at the next instrument edition (never mid-edition — see §4). Canary hits are
logged and reviewed before any rotation decision, since the goal is detecting training-data leakage,
not policing legitimate paraphrase.

## 4. Rotation

- **Held-out tasks rotate on instrument version bumps only, never mid-edition.** The instrument is
  hash-locked per edition (current: `1.3.0`); swapping held-out task content mid-edition would break
  score comparability across scans run against the same locked instrument and violates the lock
  itself. A rotation is a new edition: new bank content, new hash, new `partition.json`.
- **Public-dev tasks are permanent once published — assume contaminated.** Once a publicDev task's
  prompt has appeared in any public artifact, it must be treated as available to any model's training
  data going forward. It is never re-used as a held-out task in a future edition, and its presence in
  publicDev is not revisited — the public bank is a fixed, disposable teaching sample, not a rotating
  pool.
- **Pre-publication swaps are permitted** (partition version bump, maintainer-approved): before a publicDev
  task's prompt has appeared in ANY public artifact, it may be swapped back to heldOut in exchange
  for a held-out task of the same type/category, since neither prompt has been exposed. Applied
  2026-08-31 (partition 1.0.0 → 1.1.0): a held-out trap (never published; no
  payments slug in the published traces cohort, Track 2 unreleased) ⇄ `pay-trap-crypto-payout`,
  which is published deliberately as the State-of-Agent-Readiness ch.5 trap-example trace (luno) —
  a burned-by-publication trap under the rule above. Task-bank content and instrument hash unchanged;
  score comparability unaffected (the partition governs publication, not scoring).

## 5. Why

This split exists because of two findings from the spec v2 red-team review:

1. **Contamination risk.** If the full task bank (prompts + ground truth) were public, a model could
   be trained or fine-tuned on it, making every subsequent score on that model meaningless as a
   measure of agent-readiness rather than memorization. Keeping the majority of every task type held
   out, and never publishing ground-truth accept-sets or citation quotes, keeps the instrument able to
   detect real capability rather than recall.
2. **Gamed-replica margin.** Red-teaming found a gamed/replica implementation could close to within a
   1.9-point margin of a genuine implementation's score when given enough visibility into the grading
   criteria. Publishing methodology and grading *logic* (so results are auditable) while withholding
   the specific held-out prompts and their accept-sets preserves the instrument's ability to
   distinguish genuine agent-readiness from a narrowly-targeted replica built to pass the visible
   exam.

These map to spec v2 decisions D3 (public methodology / private exam split) and D4 (permanent
publicDev disposal + rotation-on-edition-only for heldOut), which this policy implements via
`partition.json`.
