---
name: ccmeter
description: Check how much of the Claude, Codex or Gemini subscription is left (5-hour window, weekly, scoped caps) with the ccmeter CLI, and what spent it with ccburn. Use before starting long, parallel or multi-agent work, when the user asks about usage, limits, quota or credits, or when a run might hit a rate limit.
---

# ccmeter: subscription usage

`ccmeter` reads the live usage of the user's subscriptions and prints one row per
window, with the percentage used and when it resets. `ccburn` shows where the usage went.
Both are CLIs from https://github.com/ramsrib/ccmeter.

## Before you run it

Check it is installed with `command -v ccmeter`. If it is missing, tell the user it
installs with `brew install ramsrib/tap/ccmeter` (or from source, per the repo README),
and ask before installing anything.

## Commands

```sh
ccmeter                      # every provider, one row per window
ccmeter --claude             # one provider: --claude, --codex, --gemini (combine any)
ccmeter --json               # snake_case JSON; resets_at is ISO-8601
ccmeter --check --at 85      # one line; exit 0 all under 85%, 2 any at/over, 3 unreadable
ccburn                       # what spent the current window: projects, sessions, hours
ccburn --codex               # the same for Codex
```

## Using the numbers

- Before heavy work (many subagents, long autonomous runs, big parallel batches), run
  `ccmeter --check` for the provider that will pay. Exit 2 means a window is nearly
  spent: tell the user which one and when it resets, and ask how to proceed rather
  than starting work that will stall or spill into paid usage.
- Report what you read plainly: the window, the percentage, and the reset time.
  Don't estimate usage from memory; read it.
- Exit 3 means a provider could not be read (not logged in, offline, CLI missing).
  Say so instead of guessing.
