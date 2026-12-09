# Contributing to the Discry Index

Discry runs the Index in the open. Here is what you can change today, what waits for a future instrument version, and what does not change.

## What is open

The instrument, the scan engine and the published data are public. Code is licensed Apache-2.0 and data CC BY 4.0, so you can run it, reuse it and cite it.

## Lane 1: pull requests, any time

Nominate an API for the Index, correct a docs URL, or fix the docs, tests or tooling. Open a pull request whenever you like. To nominate without a pull request, use the "Nominate an API" issue form.

## Lane 2: issues only

Proposed changes to checks, tasks, scoring or bands start as an issue ("Question about the method"). They wait for a future instrument version, and that version has no date yet. Files listed in `instrument-lock.json` do not change before then, and the lock check fails any pull request that changes them.

## Lane 3: never

A score is never changed by argument, vendor-supplied results are not accepted, and nothing may touch the held-out tasks. Only scans Discry runs enter the Index.

## Pace

Requests are reviewed about once a month and scan batches run a few times a year. There is no promised response time, so expect a wait.

## What you can reproduce

Outside the project, only the public tasks can be reproduced. Most tasks are held out, so a full score cannot be recomputed from the repo alone.

## Rescans

Fixed something since your API was scanned? Use the "Request a rescan" issue form. Requests are reviewed in the monthly pass and queued for the next scan batch; the issue is labelled `queued` when that happens. The new score can go up or down.

## Corrections

To report a wrong score, use the "Report a wrong score" issue form, or write to legal@discry.ai.

## Licence of contributions

Code you contribute is accepted under the Apache License 2.0, and data under CC BY 4.0, the same terms the repository uses.

Maintained by Discry LLC.
