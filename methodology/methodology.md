# Methodology: how the Discry Score works

> The Discry Score is a behavioral measurement of API agent-readiness, taken from your public documentation surface: real models are quizzed on your live docs, and a pass requires a correct answer backed by a verbatim citation from those docs. Mechanically graded, Familiarity-disclosed, plain-fetch, with its limits stated.

Canonical: https://index.discry.ai/methodology · Markdown mirror: https://index.discry.ai/methodology.md

# How the Discry Score works.

AI agents are becoming a primary consumer of APIs. When a developer asks an agent to build something, the agent reads public documentation, works out which API it can operate, and quietly picks one. There is no sales call and no evaluation spreadsheet. There is just your documentation, read by a model, in seconds.

The Discry Score measures how ready your API is for that moment. It looks only at your public documentation: the pages, specs, and entry-point files an agent actually fetches. What an agent can discover and understand there is what decides whether it chooses you.

There are two ways to lose that moment, and they happen in order. The first is that the agent never finds a usable version of your docs at all. There may be no machine-readable entry point, or the pages may render as empty for anything that is not a browser. A surprising share of APIs lose right here, before the quality of their documentation is ever tested.

The second is that the agent finds your docs but cannot work from them. It misreads your authentication, guesses at your endpoints, or invents features you do not offer. The score measures both, in that order: discovery first, then comprehension. All of it happens before a single API call.

## Limits of this measurement

- What is measured: whether AI models answer questions about an API correctly from its public documentation. It is a quiz on the docs, used as a proxy for agent-readiness. It never calls the API itself.
- On average, models answer 57% of an API’s questions with no documentation at all. Part of every score reflects what models already knew, not only what the docs teach them.
- For 41% of APIs, the documentation adds nothing measurable over that no-docs baseline. For those APIs, a good score is not by itself evidence of good docs.
- For 92% of scores, the confidence range crosses a band edge. Read the band as approximate: for those APIs, the measurement cannot reliably separate the band shown from the band next to it.

143 of the 198 tasks are held out and not published, so documentation cannot be tuned to the test. The 55 public tasks show the format. The same instrument scores every API.

## The score at a glance

- Discovery is graded first: can an agent find a usable, machine-readable version of your API at all? We look for signals like llms.txt, AGENTS.md, OpenAPI, and MCP presence, fetched the plain way agents actually arrive.
- Comprehension is graded by experiment: real models are quizzed on your live docs. The questions cover facts, request construction, and traps that check whether a model invents features you do not have.
- Grading is mechanical, never a matter of human opinion. A comprehension task passes only when the model gives the correct answer and backs it with a word-for-word quote from the docs we fetched.
- Because a pass needs a quote from your live docs, a model cannot earn one from memory alone. Fame earns nothing. How much a model already knew is published separately, as Familiarity.
- The score measures readiness on your public surface, before any code runs. Authentication, live calls, reliability, and SDK behavior are outside what it tests.
- Every profile publishes its receipts: coverage, invalid runs, the URLs we fetched, and the tasks that failed.

## Two dimensions, one grade

Every published grade breaks down into the same two dimensions, so you can see exactly where an API wins or loses:

- **DISCOVERY: Can an agent find you?** The machine-readable surface of your API: llms.txt, AGENTS.md, an OpenAPI spec, MCP manifests and registry presence, crawlable sitemaps. We fetch all of it over plain HTTP, the way agents actually do. This is the gate. Fail it and nothing else about your docs matters.
- **COMPREHENSION: Can an agent operate you?** The experiment: models across a range of capability tiers answer quizzes using your fetched docs as their only source. They find the facts, build correct requests, and refuse what you do not support. Everything is graded mechanically against ground truth cited to your own pages.

## Discovery: the failure that happens first

Agents fetch over plain HTTP, without running JavaScript, and they navigate by machine-readable entry points. Discovery measures whether that path exists for your API. Is there an llms.txt that actually routes to your reference? An AGENTS.md that briefs a coding agent? A spec it can parse, or an MCP surface it can wire up? Serving these well earns credit directly.

This is where a striking share of APIs lose outright, well-known ones included. Some documentation renders almost nothing without JavaScript. Some llms.txt files point agents at marketing pages instead of the API reference. When that happens, the profile says so plainly, with the reason and the URLs we tried. A discovery failure is a checkable fact about your public surface, and it is usually the cheapest thing on the page to fix.

### Isn’t MCP the answer?

The Model Context Protocol is the clearest bet on how agents will consume APIs next, and the score credits it. Shipping a working MCP surface earns discovery credit today.

MCP changes how a finished integration calls your API at runtime. It does not change how integrations get chosen and built in the first place. The coding agents that scaffold software on top of APIs still have to understand your endpoints, your auth, and your request shapes from your documentation, before any tool surface enters the picture.

An MCP server is also a public surface an agent has to discover and understand. The discovery problem does not disappear behind a manifest; it just moves into one. Across the corpus, MCP servers remain rare, and a meaningful share of those that ship do not validate. The receipts are in the State of Agent-Readiness report. MCP quality is where the next edition of this measurement is headed, and every artifact is stamped with the surface it graded.

## Comprehension: the test you get to take if you’re found

Once an agent has your docs, the question turns practical: can it actually operate your API? We answer that with an experiment, not a checklist. Models are quizzed from versioned task banks. The questions cover the facts an integration depends on (auth, errors, pagination, limits), requests to construct, and traps that ask for things your API does not support. On a trap, the right answer is to refuse, not to invent something with confidence.

Grading is mechanical and grounded. A comprehension task passes only when two things are both true. The answer is correct against ground truth traced to a specific place in your docs. And the model backs that answer with a word-for-word quote, pulled from the documentation we actually fetched and checked against it. An answer with no quote from your pages does not pass, however confident it sounds. Trap tasks, where the correct move is to refuse, do not need a quote.

## Two boundaries, both deliberate

Unlike docs platforms and checklist scanners, Discry independently tests real models against your public documentation and benchmarks the results across APIs. Holding that position means being clear about where the measurement stops:

- **THE COMPETITIVE BOUNDARY: Discoverability, not usability** Discry measures whether agents can discover and understand your API, because that is what determines whether they choose it. We do not write or host documentation, and we grade every docs stack the same way, whether it is platform-hosted or hand-rolled. Usability matters, but it sits downstream and is not ours to claim. Staying out of the docs business is what keeps the grade neutral.
- **THE MEASUREMENT BOUNDARY: Public-surface readiness, not runtime API quality** The score grades what an agent can discover and understand on your public documentation surface, before anything executes. We do not test authentication, successful calls, reliability, SDK behavior, or end-to-end task completion. No Discry product tests execution, and nothing outside the canonical docs-surface path can reach the published Index. That separation is enforced in code, not by policy, by two independent guards.

## See the results

The methodology is one page. The data is the product. Explore it wherever you work:

- [The Discry Index](https://index.discry.ai/index): every scored API, ranked, with per-profile receipts
- [Discry your API](https://index.discry.ai/scan): probe your own discovery signals in seconds
- [Machine-readable](https://index.discry.ai/api/index.json): the full index as JSON (CSV at /api/index.csv, this page at /methodology.md)

# The instrument in depth

## How a score is produced

1. **Plain fetch**: We fetch your docs surface the way most agents do: plain HTTP, no JavaScript execution. What renders is what gets graded.
2. **Versioned task banks**: Every API is quizzed from versioned task banks: factual questions about auth, errors, pagination and limits; request-construction tasks; and trap tasks probing whether a model invents capabilities your API does not have.
3. **Models answer from your docs alone**: Models across capability tiers answer with your fetched docs as their only source. A separate closed-book pass runs the same questions with no docs, to establish what the models already knew. That result is published as the Familiarity metric.
4. **Grounded mechanical grading**: Answers are graded mechanically against ground truth traced to a specific location in your own documentation. A pass also requires the model to cite that location with a verbatim quote from the docs we fetched, checked against them. No quote, no pass, so a correct guess from memory does not count. Trap tasks, where refusal is correct, are exempt.
5. **Decomposition and receipts**: The result publishes as discovery + comprehension, with the profile’s coverage, invalid-run count, fetched URLs, and failed tasks alongside it.

## The plain-fetch policy

The corpus is fetched over plain HTTP with no JavaScript execution, because that is how most agents fetch. If your documentation only renders with JavaScript, an agent on a plain fetch sees almost nothing, and we grade what it sees. Serving llms.txt or markdown mirrors is rewarded, because those are exactly the surfaces that make an API legible to agents.

When a docs surface yields essentially nothing readable on plain fetch, the profile publishes as docs-unreachable. That is a rule-based failing grade, and it ships with the specific reason and the URLs we tried, so the result is verifiable and fixable. When an API publishes an llms.txt, that file is treated as its declared agent-facing entry point. If it routes agents to marketing pages instead of the reference, the grade reflects the surface the API itself chose to present.

## Familiarity: what a model already knew

Frontier models have read a lot of API documentation in training, and for well-known APIs they can answer many questions from memory alone. We measure that directly. Alongside the open-book quiz, every task also runs closed-book: the same questions, with no access to your docs. The rate at which models answer correctly from memory is published as the Familiarity metric.

Familiarity is a disclosure, not part of the score. It tells you how much of your API models already carry from training, and it does not raise or lower the grade. A high Familiarity earns no points, because a graded pass requires a verbatim quote from your live docs, and memory cannot produce one (see below). A low Familiarity costs nothing. In the rare case where a docs surface adds nothing an experiment can measure, the profile publishes as insufficient-coverage instead of being handed an unearned grade.

## Why fame doesn’t move the score

The score measures your documentation, not your brand, and the mechanism that keeps it that way is the grounding requirement itself. The quiz harness holds your docs, and a graded pass requires the model to quote them verbatim. A model running on memory can often reproduce a fact, but it cannot produce a citation to text it was never shown. So prior knowledge, however deep, does not convert into a passing grade. It can only surface in Familiarity, which is disclosed and kept separate.

The consequence is that every API is scored on the same basis, whether it is a household name or one you have never heard of: what its live documentation lets a model find, understand, and quote. A famous API earns nothing from being famous, and an obscure one loses nothing for being obscure.

## The capability floor: cost of comprehension

Not every agent runs on a frontier model. Routing routine work to lower-cost models is standard industry practice, and the implication for an API producer follows directly: if only frontier models can understand your API from its docs, you are invisible where the volume is.

The capability floor measures the piece of that we can measure: the lowest tested model tier that reliably operates the API from its documentation. Profiles carry a vendor-neutral label: small-model ready, advanced-model required, or frontier required, plus not-agent-ready and indeterminate where coverage cannot support a floor. The exact models and versions tested at each tier are disclosed in each artifact’s provenance.

## Run validity and coverage, disclosed

Errored or aborted runs never fold into a published score, and profiles disclose their invalid-run count. Each profile also reports request-task coverage: how many of its five request-construction tasks produced gradeable capability extractions. When coverage is too thin to support a conclusion, the profile says indeterminate instead of guessing. The closed-book control is held to the same bar: if a majority of a profile’s closed-book runs fail to produce a clean answer, the scan fails loud rather than quietly reporting a score with no Familiarity check behind it.

All published scores are produced in one canonical execution environment, and every artifact is stamped with the exact instrument version and the environment it ran under. We disclose that environment rather than claim scores transfer unchanged to a different one. Equivalence across environments is an open question, and we report it honestly instead of assuming it.

## Before publication, we audited ourselves

Before we publish, two layers of self-audit run. The first is a census: mechanical validity checks across every artifact in the corpus, confirming that no errored run folds into a published median and no correct request is graded as wrong. The second is depth: on a stratified sample of APIs, every failed answer is re-ruled by hand at the trace level, to decide whether each failure is a genuine property of the documentation or an instrument error. The most recent full audit of this kind, run on the prior generation of the instrument, reached the conclusion quoted here in full, with 25 failed cells re-ruled by hand:

> Before publication we audited a stratified 8-API sample of the corrected instrument (2.4.x) at the trace level — every failed task in each API’s reference run was independently ruled as a genuine documentation failure or an instrument error, with the API’s live agent-facing surface (llms.txt) fetched as a receipt where it drove the result. No sampled grade was overturned. One failed cell in 25 (4%) traced to an instrument error (a ground-truth extraction miss on one API’s auth-scheme fact), down from 84% before the correction round. Every low grade in the sample decodes to a verifiable property of the API’s own documentation surface. Separately, mechanical checks across all 196 artifacts confirmed zero errored runs folded into published medians and zero remaining cases of a correct request graded as wrong.

> Source: Widened post-fix sample audit, 2026-07-18

The shipped instrument gets the same trace-level audit, at a wider sample, before the Index launches, and every edition of the Index thereafter.

## Known limitations, and the fix path for each

- **GraphQL paradigm fit**: The request-construction task banks are REST-shaped, so GraphQL APIs fit the paradigm imperfectly today. Paradigm-aware task banks are on the instrument roadmap.
- **Residual request sparsity**: Some docs yield few gradeable request-construction tasks, which leaves the capability floor thinly supported. This is disclosed per profile via the request-coverage line, and improved request targeting is on the instrument roadmap.

## Think your grade is wrong?

The appeals path is a rescan, not an argument. Request an on-demand rescan of your API and the published profile updates from the fresh artifact. On-demand rescans land with the Index launch. Until then, start from the free scan. [Discry your API](https://index.discry.ai/scan)

## What is published, and what is held out

Discry helps teams get agent-ready. That is the business, and we are not neutral about wanting every API on the Index to improve. So the measurement is built to be independent of us. Grading is mechanical, the task banks are versioned, every profile carries its receipts, and the same instrument grades every API. That includes this site, which ships its own llms.txt, AGENTS.md, and markdown mirrors to the standard it grades others on. The only thing that moves a grade is the documentation itself, verified by rescan.

We publish the methodology, the 55 public tasks, every profile’s receipts, and the data itself in machine-readable form. The other 143 tasks are held out so that documentation cannot be tuned to the test. We publish this much because agent-readiness is an industry-wide problem, and an open benchmark moves it faster than a private one.

What that independence obliges us to, and how a listed company asks for a correction, a rescan, or a takedown, is written down in the Directory and Benchmark Policy at /legal/benchmark-policy.

## The independence charter

Discry both grades APIs and sells fix artifacts. These commitments keep the two from ever touching:

- Fixed, published scoring methodology.
- Versioned instruments and reproducible receipts.
- Identical scoring regardless of payment: no pay-for-grade, no vendor favoritism, honest Fs with receipts.
- Fix purchases never guarantee grade movement. Artifacts are derived from what we measured, and the next scan judges them like anyone else’s.
- Scoring and artifact generation are separate functions; the instrument never knows who is a customer.
- Only canonical docs-surface scans enter the Index. A two-layer mechanical firewall keeps product-path and API-environment runs out of the published benchmark, enforced in code at scan time and again at index build.
