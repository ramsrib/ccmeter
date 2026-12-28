---
name: ccmeter
description: Read how much of the Claude, Codex or Gemini subscription is left (5-hour window, weekly, scoped caps such as a model's own cap) with the ccmeter CLI, and what spent it with ccburn. Use before work that will spend a lot of model usage (many subagents, long autonomous runs, parallel batches), and when the user asks about usage, limits, quota, resets or credits for one of those subscriptions, or what spent them.
---

# ccmeter: subscription usage

`ccmeter` prints one row per usage window: the percentage used and when it resets.
Captured output also says how much of the week is gone on weekly rows: used well above
that runs out early, well below it expires unspent.
`ccburn` attributes what was spent, from local session logs. Both are CLIs from
https://github.com/ramsrib/ccmeter.

## Before you run it

`command -v ccmeter`. If it is missing, say so, tell the user it installs with
`brew install ramsrib/tap/ccmeter`, and ask before installing anything. A missing CLI
is not a quota reading.

## Commands

Name the provider that will pay for the work, so unrelated windows don't count:

```sh
ccmeter --claude                  # one provider: --claude, --codex, --gemini (combine any)
ccmeter --claude --check --at 85  # one line: exit 0 all under 85%, 2 any at or over, 3 unreadable
ccmeter --claude --json           # snake_case JSON: resets_at (ISO-8601) per window; a scoped
                                  # cap shares its group's resets_at. Weekly windows add
                                  # week_gone_pct
ccburn                            # what spent the current weekly window (else the last 7 days)
ccburn --codex                    # the same for Codex
```

A plain run (no `--check`) exits 0 when any picked provider was read and 1 when none was.
With `--check`, 3 (a provider could not be read) takes precedence over 2.

## Using the numbers

- Before heavy work, run `--check` for the paying provider. On exit 2, run the same
  selector with `--json` to get each tight window's reset time. A tight scoped cap (one
  model's own weekly cap) matters only if the planned work uses that model. Tell the
  user which window, how full, and when it resets, and ask how to proceed rather than
  starting work that will stall or spill into paid usage.
- Exit 3 means a provider could not be read (not logged in, offline, CLI missing, or a
  Codex snapshot older than its window's reset): say so instead of guessing.
- Claude readings are live. Codex can fall back to its most recent local rate-limit
  snapshot, and Gemini to a recent cached reading. The plain output labels these
  ("snapshot ... ago", "read ... ago"); in `--json` a reading without `live: true` is
  one, aged by `captured_at_ms`; `--check` does not show it. Pass the age on with the
  number rather than presenting it as current.
