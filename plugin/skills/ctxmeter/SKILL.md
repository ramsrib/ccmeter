---
name: ctxmeter
description: Check how full this Claude Code session's context window is, and so how close it is to auto-compaction, with the ctxmeter CLI. Use before reading many large files or starting a long task in one session, when the user asks how much context is left, or to compare several running sessions.
---

# ctxmeter: context-window usage

`ctxmeter` reads the session transcript and prints how many tokens of the context
window are in use. It is a CLI from https://github.com/ramsrib/ccmeter.

## Before you run it

Check it is installed with `command -v ctxmeter`. If it is missing, tell the user it
installs with `brew install ramsrib/tap/ccmeter` (the same package as ccmeter), and ask
before installing anything.

## Commands

```sh
ctxmeter                     # this session (reads $CLAUDE_CODE_SESSION_ID)
ctxmeter --all               # sessions active in the last 24h, newest first
ctxmeter --session ID        # one session by id
ctxmeter --json              # machine-readable
ctxmeter --threshold 80      # exit 1 when usage is at or above 80%
```

Exit: 0 normal, 1 at or above `--threshold`, 2 usage could not be determined.

## Using the number

- Before a step that will pull a lot into context (reading many large files, long
  logs, a broad search), check first. Near the limit, prefer delegating the reading to
  a subagent and keeping only its conclusion, or suggest the user compacts or starts a
  fresh session.
- `--limit N` sets the window size when the model's default can't be inferred.
