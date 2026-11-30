# The Discry Index

The Discry Index measures whether AI models can find and understand an API from its public documentation. This repository holds the locked instrument, the scan engine and the published data behind https://index.discry.ai.

## Limits of this measurement

Read these before any score.

- What is measured: whether AI models answer questions about an API correctly from its public documentation. It is a quiz on the docs, used as a proxy for agent-readiness. It never calls the API itself.
- On average, models answer 57% of an API's questions with no documentation at all. Part of every score reflects what models already knew, not only what the docs teach them.
- For 41% of APIs, the documentation adds nothing measurable over that no-docs baseline. For those APIs, a good score is not by itself evidence of good docs.
- For 92% of scores, the confidence range crosses a band edge. Read the band as approximate: for those APIs, the measurement cannot reliably separate the band shown from the band next to it.
- 143 of the 198 tasks are held out and not published, so documentation cannot be tuned to the test. The 55 public tasks show the format. The same instrument scores every API.

## How to read a score

Each API gets a score from 0 to 100, always shown as two parts: **Discovery** (can an agent find a usable, machine-readable version of the docs, fetched the plain way agents arrive) and **Comprehension** (do models answer the quiz correctly from those docs). A comprehension task passes only when the answer is right and is backed by a word-for-word quote from the fetched docs. Grading is mechanical.

Each row in `data/index-v2.json` carries `scores.overall`, `scores.discovery`, `scores.comprehension`, a confidence interval (`scores.ci`), a `borderline` flag when that interval crosses a band edge, the band (`scores.bandId`) and the capability floor: the lowest tested model tier that reliably operates the API from its docs. Band edges are 85, 75, 60 and 40, defined in `packages/scan-engine/config/label-scheme.json`. Familiarity, what models answer with no docs, is published alongside and does not change the score.

The full method: https://index.discry.ai/methodology (a copy is in `methodology/`).

## What is in this repository

| Folder or file | What it is | Licence |
|---|---|---|
| `harness/`, `packages/scan-engine/` | The scan engine and its config, as locked | Apache-2.0 |
| `instrument-lock.json` | The lock: one sha256 per instrument file and one hash over all of them | Apache-2.0 |
| `scoring/schema.json`, `scoring/contract/` | Score and scan-report schemas | Apache-2.0 |
| `scoring/holdout/partition.public.json` | Which tasks are public; the held-out side as counts per category and one sha256 | Apache-2.0 |
| `scoring/holdout/*.md` | The holdout policy and the instrument version note | CC BY 4.0 |
| `tasks/public/` | The 55 public tasks: id, type, capability and prompt. No answers | CC BY 4.0 |
| `data/index-v2.json` | Every published row of the Index | CC BY 4.0 |
| `data/scan-detail-v2/` | Per-API scan detail | CC BY 4.0 |
| `data/traces/` | Full traces for 9 APIs, with held-out prompts and answers removed | CC BY 4.0 |
| `methodology/` | The methodology text | CC BY 4.0 |
| `scripts/` | The lock check and its tests, and `instrument-hash.mjs`, the hashing code the lock was made with | Apache-2.0 |
| `PUBLISHED-EXCEPTIONS.json` | Locked files published with a change, and why | Apache-2.0 |

Code is under the Apache License 2.0 (`LICENSE`). Data, tasks and methodology text are under CC BY 4.0 (`DATA-LICENSE`), which also gives the attribution string to use.

## What you can and cannot check yourself

You can:

- read the scoring code and the engine that produced every published score;
- check the published engine against the lock: `node scripts/verify-lock.mjs` (Node 22, no dependencies). It verifies 17 of the 30 locked files byte for byte, confirms that the 12 task banks are absent, and checks the one disclosed exception in `PUBLISHED-EXCEPTIONS.json`;
- read the 55 public prompts and the 9 published traces.

You cannot rerun a scan from this repository. The task banks and the answer keys are held out, and a scan needs them. For the 12 task banks and the one disclosed exception, the match to the lock rests on Discry LLC's statement.

## Version note

The lock and `harness/config/harness.json` carry the internal label 3.0.0; the published name of the same locked instrument is 3.0.1, and the data uses it (see `scoring/holdout/instrument-version-note.md`). In the data, the scan machine's host name is replaced with `discry-scan-host`.

## Maintenance

Maintained by Discry LLC. Issues and pull requests are reviewed about once a month, and scan batches run about once a quarter. There is no promised response time. How to contribute: `CONTRIBUTING.md`.

## Where to find the Index

- The live Index: https://index.discry.ai
- The MCP server: https://index.discry.ai/mcp
