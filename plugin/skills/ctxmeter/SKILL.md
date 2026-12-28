---
name: ctxmeter
description: Read how full this Claude Code session's context window is with the ctxmeter CLI, or compare several running sessions. Use before pulling a lot into the session's context (many large files, long logs, broad search output), and when the user asks how much context is left or which session is fullest.
---

# ctxmeter: context-window usage

`ctxmeter` reads a session's transcript and prints the tokens in use against the
context window. It is a CLI from https://github.com/ramsrib/ccmeter.

## Before you run it

`command -v ctxmeter`. If it is missing, tell the user it installs with
`brew install ramsrib/tap/ccmeter` (the same package as ccmeter), and ask before
installing anything.

## Commands

Inside a Claude Code session, ctxmeter reads `$CLAUDE_CODE_SESSION_ID`, so it names
this session exactly. Without it (a plain terminal) it falls back to the newest
transcript for the directory and says it guessed; don't report a guessed reading as
this session's.

```sh
ctxmeter                      # this session
ctxmeter --json               # machine-readable
ctxmeter --all                # sessions active in the last 24h
ctxmeter --session ID         # one specific session
ctxmeter --threshold 80       # exit 1 at or above 80%
```

Exit: 0 normal, 1 at or above `--threshold` (with `--all`, any session), 2 usage could
not be determined (with `--all`, of any session, when none is at the threshold) (also right after a compaction, until the next reply).

## Reading the number

- The percentage is against the window of the model the session recorded (200k when
  ctxmeter can't tell). If a model it doesn't know has a larger one, pass `--limit`.
- Claude Code compacts before the window is completely full. For how close compaction
  is, the user's `/context` command is authoritative; ctxmeter is for a quick number,
  for scripts and hooks, and for comparing sessions.
- Near the limit, before a step that will read a lot, prefer delegating the reading
  to a subagent and keeping only its conclusion, or suggest compacting or a fresh
  session.
