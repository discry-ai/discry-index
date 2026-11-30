# Instrument version note — published string vs. lock-file label

**Published version string: `3.0.1`**

Defined as instrument hash `018b7576a23f035e90a6c1b5940ceb493d0fa3b84a8665cc153e690b7d1948bf`
(hash chain: `834ba834` → `9ec70564` → `018b7576`).

## Why this note exists

`instrument-lock.json`'s `harnessVersion` field reads `"3.0.0"`. That is a **stale label** —
it was never bumped when the 3.0.1 citation-grounding fold-in shipped, and all scans currently
run under that fold-in (grounded against the locked hash above). The lock file itself is
correct and must not be edited to "fix" this: `instrumentHash` is the source of truth for
scoring integrity, and editing `harnessVersion` post-lock would look like (and risk becoming)
an unreviewed scoring change. The mismatch is tracked as an open decision to eventually bump
the label to match:
`roadmap/decisions/2026-08-12/proposal-D-instrument-lock-version-bump-1786563301267.json`.

## Resolution rule

**All public surfaces resolve `{{INSTRUMENT_VERSION}}` to `"3.0.1"`, sourced from this note,
cross-checked against the hash** (`018b7576a23f035e90a6c1b5940ceb493d0fa3b84a8665cc153e690b7d1948bf`)
in `instrument-lock.json` — not against the file's own `harnessVersion` field, which remains
`"3.0.0"` until the open decision above is acted on.

If `instrument-lock.json`'s `instrumentHash` ever changes, this note is stale and must be
re-verified against the new hash chain before any surface trusts `"3.0.1"` again.
