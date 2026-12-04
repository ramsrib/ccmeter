# ccmeter plugin for Claude Code

Two skills that teach Claude Code when to read the ccmeter CLIs instead of guessing:

- **`ccmeter`**: how much of the Claude, Codex or Gemini subscription is left, per
  window, before work that will spend a lot of it, and what spent it (`ccburn`).
- **`ctxmeter`**: how full this session's context window is, before pulling a lot into it.

The skills call the command-line tools, so install those first:

```sh
brew install ramsrib/tap/ccmeter
```

Then, inside Claude Code:

```
/plugin install ccmeter --marketplace ramsrib/ccmeter
```

What the CLIs touch: ccmeter reads each tool's own local login (Claude Code, Codex,
Antigravity) to call that provider's usage endpoint (or the gateway in
`ANTHROPIC_BASE_URL`, when Claude Code is routed through one), and keeps a local
history file; ccburn and ctxmeter only read local session transcripts.

Claude uses the skills on its own when they apply; you can also invoke them as
`/ccmeter:ccmeter` and `/ccmeter:ctxmeter`. Source, CLI documentation and license:
https://github.com/ramsrib/ccmeter (MIT).
