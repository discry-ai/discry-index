<div align="center">

<img src=".github/readme/discry-mark.svg" width="64" alt="">

# The Discry Index

**Scores for how well AI agents can find and understand an API from its public docs.**<br>
The ranked data, the locked scan engine that produced it, and the method. Free to use and cite.

[Browse the Index](https://index.discry.ai) · [Use it from your agent](#use-it-from-your-agent) · [Get the data](#get-the-data) · [Methodology](https://index.discry.ai/methodology)

[![lock](https://github.com/discry-ai/discry-index/actions/workflows/lock.yml/badge.svg)](https://github.com/discry-ai/discry-index/actions/workflows/lock.yml) ![instrument 3.0.1](https://img.shields.io/badge/instrument-3.0.1-FFB23E) ![code Apache-2.0](https://img.shields.io/badge/code-Apache--2.0-5A6B8C) ![data CC BY 4.0](https://img.shields.io/badge/data-CC%20BY%204.0-5A6B8C)

</div>

<br>

<img src=".github/readme/score-distribution.svg" width="100%" alt="Histogram of Discry Scores across the Index, coloured by band, with the median marked.">

## Why it exists

Coding agents choose APIs and write the integration code by reading documentation. When the docs are hard to fetch or easy to misread, the agent guesses, and the bug lands in your code. The Index measures that, API by API, with the same locked instrument for every one.

Use it to pick APIs your agent will get right, to see what your own docs are missing, or as a dataset that no vendor supplied.

Every score comes in two parts because the two fail differently. Postmark scores 97.5 on **Comprehension** (models answer questions correctly once they have the docs) but 42.1 on **Discovery** (an agent struggles to find a machine-readable copy in the first place). One number would hide which fix matters.

## Use it from your agent

The Index is an MCP server. In Claude Code:

```sh
claude mcp add --transport http discry https://index.discry.ai/api/mcp
```

Then ask something like *"Which email API do agents read best?"* or *"What does Discry say about Stripe's docs?"*. Two tools, both read-only: `discry_find` (search by need or category) and `discry_profile` (the full score for one API). Install steps for Cursor, VS Code and other clients are at [index.discry.ai/mcp](https://index.discry.ai/mcp).

## Get the data

Every published row is in [`data/index-v2.json`](data/index-v2.json). No key, no account:

```sh
curl -sL https://raw.githubusercontent.com/discry-ai/discry-index/main/data/index-v2.json \
  | jq '.apis[] | select(.slug=="postmark") | .scores | {overall, discovery, comprehension, bandId}'
```

```json
{ "overall": 80.9, "discovery": 42.1, "comprehension": 97.5, "bandId": "T4" }
```

Each API also has a page with its checks and failed tasks: `index.discry.ai/api/{slug}`, for example [postmark](https://index.discry.ai/api/postmark).

## Check your own docs

[index.discry.ai/scan](https://index.discry.ai/scan) runs the discovery checks against any docs URL, live and free. The comprehension quiz runs only in Discry's scan batches; to get an API into the next one, [nominate it](https://github.com/discry-ai/discry-index/issues/new/choose).

## What the Index shows

<img src=".github/readme/agent-files.svg" width="100%" alt="Share of scored APIs that publish each agent-facing file (robots.txt, llms.txt, sitemap.xml, llms-full.txt, OpenAPI spec, MCP Registry listing, /.well-known MCP, AGENTS.md) and the median score with and without each.">

Most APIs already publish `robots.txt`, `llms.txt` and a sitemap. Fewer than half publish an OpenAPI spec where an agent can find it, and very few publish `AGENTS.md` or a `/.well-known` MCP entry. APIs that publish each file score higher on median. Part of that gap comes from the discovery checks themselves, so treat it as a pointer to what to check first, not as proof that one file raises a score.

## How a score works

<img src=".github/readme/how-a-score-works.svg" width="100%" alt="Diagram: public docs, fetched over plain HTTP, feed Discovery and Comprehension, which combine into the Discry Score with a band and capability floor.">

Each API gets a score from 0 to 100, always shown as two parts: **Discovery** (can an agent find a usable, machine-readable version of the docs, fetched the plain way agents arrive) and **Comprehension** (do models answer the quiz correctly from those docs). A comprehension task passes only when the answer is right and is backed by a word-for-word quote from the fetched docs. Grading is mechanical.

| Band | Score | What it means |
|---|---|---|
| Sharp | 85 and up | Agents read these docs at full fidelity |
| Clear | 75 to 84 | Readable with minor friction |
| Legible | 60 to 74 | Usable, with real gaps |
| Murky | 40 to 59 | Agents misread these docs often |
| Opaque | below 40 | Effectively unreadable to agents |

Band edges are defined in `packages/scan-engine/config/label-scheme.json`. Each row in `data/index-v2.json` also carries a confidence interval (`scores.ci`), a `borderline` flag when that interval crosses a band edge, and the capability floor: the lowest tested model tier that reliably operates the API from its docs. Familiarity, what models answer with no docs, is published alongside and does not change the score.

The full method: https://index.discry.ai/methodology (a copy is in `methodology/`).

## Limits of this measurement

Read these before you lean on any single score.

- What is measured: whether AI models answer questions about an API correctly from its public documentation. It is a quiz on the docs, used as a proxy for agent-readiness. It never calls the API itself.
- On average, models answer 57% of an API's questions with no documentation at all. Part of every score reflects what models already knew, not only what the docs teach them.
- For 41% of APIs, the documentation adds nothing measurable over that no-docs baseline. For those APIs, a good score is not by itself evidence of good docs.
- For 92% of scores, the confidence range crosses a band edge. Read the band as approximate: for those APIs, the measurement cannot reliably separate the band shown from the band next to it.
- 143 of the 198 tasks are held out and not published, so documentation cannot be tuned to the test. The 55 public tasks show the format. The same instrument scores every API.

## Verify it yourself

You can:

- read the scoring code and the engine that produced every published score;
- check the published engine against the lock: `node scripts/verify-lock.mjs` (Node 22, no dependencies). It verifies 17 of the 30 locked files byte for byte, confirms that the 12 task banks are absent, and checks the one disclosed exception in `PUBLISHED-EXCEPTIONS.json`;
- read the 55 public prompts and the 9 published traces.

You cannot rerun a scan from this repository. The task banks and the answer keys are held out, and a scan needs them. For the 12 task banks and the one disclosed exception, the match to the lock rests on Discry LLC's statement.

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
| `scripts/` | The lock check and its tests, `instrument-hash.mjs` (the hashing code the lock was made with), and `readme-figures.mjs` (draws the figures above from the data) | Apache-2.0 |
| `PUBLISHED-EXCEPTIONS.json` | Locked files published with a change, and why | Apache-2.0 |

Code is under the Apache License 2.0 (`LICENSE`). Data, tasks and methodology text are under CC BY 4.0 (`DATA-LICENSE`), which also gives the attribution string to use.

## Version note

The lock and `harness/config/harness.json` carry the internal label 3.0.0; the published name of the same locked instrument is 3.0.1, and the data uses it (see `scoring/holdout/instrument-version-note.md`). In the data, the scan machine's host name is replaced with `discry-scan-host`.

## Contributing

Nominate an API, fix a docs URL, or report a score you think is wrong through the [issue forms](https://github.com/discry-ai/discry-index/issues/new/choose). Pull requests for docs, tests and tooling are welcome any time; changes to checks, tasks or scoring start as an issue and wait for a future instrument version. The details are in [`CONTRIBUTING.md`](CONTRIBUTING.md).

Maintained by Discry LLC. Issues and pull requests are reviewed about once a month, and scan batches run about once a quarter. There is no promised response time.

If the Index is useful to you, a star helps other people find it.
