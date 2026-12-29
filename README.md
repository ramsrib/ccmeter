# ccmeter

Three small tools for people who live in **Claude Code** and **Codex** (`ccmeter` also
meters **Gemini** through the Antigravity CLI):

- **`ccmeter`** — how much of your *subscription* is left (5h window, weekly, credit spend).
- **`ctxmeter`** — how full the *current session's context window* is, and thus how close
  it is to an auto-compact.
- **`ccburn`** — where the subscription *went*: which projects, sessions, models and
  callers spent it, and when.

The meters answer *do I have room to start this?*; ccburn answers *what ate it?*

**`ccmeter`** — what's left of the subscription, per window:

```
$ ccmeter
Claude max · live
  5h         13%  █░░░░░░░░░  resets in 1h 27m · 12:50 PM
  weekly     47%  █████░░░░░  resets in 3d 2h · 02:00 PM
  └ Fable    71%  ███████░░░  resets in 3d 2h · 02:00 PM · draws from weekly

Codex Pro 200 · live
  weekly      9%  █░░░░░░░░░  resets in 6d 9h · 08:25 PM

Gemini · live
  5h          6%  █░░░░░░░░░  resets in 4h 5m · 05:56 PM
  weekly      3%  ░░░░░░░░░░  resets in 5d 22h · 12:21 PM
```

**`ctxmeter`** — how full this session's context window is:

```
$ ctxmeter
  9b6977e9 dotfiles          23%  ██░░░░░░░░  232k / 1000k · just now
```

**`ccburn`** — what spent it:

```
$ ccburn --codex
Codex  · since 09/26, 09:58 (weekly window) · weekly 0→91%, +91% attributed · $412 at API rates · 3402 calls
  by project
     37%    +33% · $152  acme/api                                   99 sessions
     33%    +30% · $136  acme/runtime                               50 sessions
      5%   +4.6% · $20.60  dotfiles                                 8 sessions
  top sessions
     +4.2% · $17.30  09/27, 05:20–07:38  gpt-6-astra  acme/api                       codex exec
            "Independent review of PR #262 at HEAD 65425224. Read-only…"
  steepest hours
    09/28, 12:00   +8.0% · $32.96  read weekly 81→89%
```

## Install

```sh
brew install ramsrib/tap/ccmeter
```

Or from source:

```sh
git clone https://github.com/ramsrib/ccmeter.git
cd ccmeter && ./setup.sh          # symlinks the tools into ~/.local/bin
```

Set `BIN_DIR=/somewhere/else ./setup.sh` to link them elsewhere.

### Claude Code plugin

The tools come with skills that teach Claude Code when to use them: `ccmeter` before
long or parallel work and when you ask about limits, `ctxmeter` before pulling a lot into
one session's context. Install the CLIs first (above), then, inside Claude Code:

```
/plugin install ccmeter --marketplace ramsrib/ccmeter
```

It asks which scope to install into (you, this project, or this repo's settings).
On Claude Code older than 2.1.275, add the marketplace first:
`/plugin marketplace add ramsrib/ccmeter`, then `/plugin install ccmeter@ccmeter`.

Runs on **node ≥ 22.18** or **[bun](https://bun.sh)**, preferring bun when both
are present (13ms startup vs 39ms). There is no build step and no dependencies —
the tools are TypeScript executed directly, by bun natively or by node's type
stripping. The commands start bun without the current directory's `.env` and
`bunfig.toml`, so the repo you run them in can't change which account they read. No
build step also means the source must stay erasable-only: no `enum`, no
`namespace`, no constructor parameter properties, or node will refuse to run it.

## ccmeter — subscription usage

```sh
ccmeter              # colored summary
ccmeter --claude     # one provider (--claude, --codex, --gemini; combine any)
ccmeter --json       # machine-readable (scripts, pre-flight quota checks)
ccmeter --check      # one line; exit 0 fine, 2 a window >= 85% (--at N), 3 unreadable
ccmeter --direct     # your claude.ai login, even inside a gateway-routed session
ccmeter --no-color
```

- **Claude** — live, from Claude Code itself: ccmeter runs `claude -p` in
  stream-json mode and sends two control requests and no prompt, `initialize`
  (which sign-in the CLI is using) and `get_usage` (the usage endpoint's numbers,
  read with that sign-in). Hooks, MCP servers and session saving are off, and it
  runs in an empty folder, so nothing is sent to a model. Claude Code reads and
  refreshes its own login, so this needs no access to the Keychain. Shows the 5h
  and weekly utilization, per-model caps such as Fable, and extra-usage credit
  spend when enabled. Signed out in the CLI reads "not logged in".

  Alongside it ccmeter reads the endpoint directly
  (`GET api.anthropic.com/api/oauth/usage`) with the Claude Code token from the
  macOS Keychain (falling back to `~/.claude/.credentials.json`), so asking the
  CLI (0.3 to 0.5 s) never makes a run slower. In a full run both start
  together, and the CLI's answer is used when it is in before the run would end
  anyway, which is nearly always, since Codex takes as long. With `--claude`
  alone the direct read (about 0.2 s) goes first, and the CLI is asked only when
  it fails. When the direct read can't answer (no readable token, a locked
  Keychain, the endpoint's 429 after a dozen or two calls in a few minutes), the
  run waits for the CLI, whose own calls kept answering through such a 429. A CLI
  that says it is signed out is the answer: ccmeter doesn't read the Keychain
  behind it. `--json` says which one answered (`"via": "cli"` or `"api"`).
  `get_usage` is marked experimental by Anthropic; a `claude` without it, an API
  key or Bedrock login, or no `claude` at all leaves the direct read.
  `CCMETER_CLAUDE_CLI=0` turns the CLI read off.
- **Claude behind a gateway** — when `ANTHROPIC_BASE_URL` points Claude Code at
  a proxy, the Keychain login may not be the account that proxy spends, so
  ccmeter meters the route instead. It reads the same variables Claude Code does
  (`ANTHROPIC_BASE_URL`, then `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY` or
  `CLAUDE_CODE_OAUTH_TOKEN`), and an agent's Bash tool inherits them. A proxy
  serves no usage endpoint, so ccmeter sends Claude Code's own quota probe (a
  one-token `"quota"` message on `claude-haiku-4-5-20251001`,
  `CCMETER_PROBE_MODEL` to change it) and reads the `anthropic-ratelimit-unified-*`
  headers Anthropic puts on every subscription response. The header reads
  `via <host>` instead of `live`, and `--json` adds a `route` field (also set
  when the credential came from the environment but went to Anthropic
  directly). The probe carries utilization but not the plan name or credit
  amounts, so in `--json` a gateway's `credits` is `{ "pct": … }` alone.

  A `claude setup-token` token in `CLAUDE_CODE_OAUTH_TOKEN` (how a machine you
  reach over SSH logs in, since its Keychain is locked there) goes straight to
  the same probe, even with no gateway: the token can't read the usage endpoint,
  and asking anyway gets it throttled there. So on such a host ccmeter shows the
  5h and weekly windows and the credit percentage, but no plan name, Fable line
  or credit amounts (Claude Code's own `/usage` is blank there for the same reason).

  It needs a gateway that forwards upstream response headers (CLIProxyAPI:
  `passthrough-headers: true`); one that strips them gets a clear error, not
  wrong numbers. A gateway that pools several accounts meters whichever one it
  picks for the probe, which may not be the account a given session is pinned
  to. Claude Code itself tracks no limits under a third-party token, so behind a
  gateway ccmeter is the only view.
- **Codex** — live: ccmeter asks Codex's app-server for `account/rateLimits/read`,
  the numbers the TUI `/status` shows, fetched from OpenAI now. When the managed
  daemon is running (`codex app-server daemon start` / `bootstrap`), it asks that one
  over its socket (`~/.codex/app-server-control/app-server-control.sock`, JSON-RPC in
  WebSocket frames), so no process starts; otherwise it starts a short-lived
  `codex app-server` (Codex's JSON-RPC mode for other programs). Nothing has to be
  running already. If that fails (codex missing or too old, logged out, offline),
  it falls back to the most recent rate-limit snapshot Codex wrote to its rollout
  logs (`~/.codex/sessions/**/*.jsonl` and `*.jsonl.zst`, and `archived_sessions`), which is only as fresh
  as the last Codex turn on this machine, and says so (`· snapshot 4m ago`).

  The plan shows by the name Codex's own `/status` gives it (Pro 200, Business
  Premium, …). When OpenAI has granted free rate-limit resets, a `reset` row says
  how many are available and when the first expires (`reset  1 available  expires
  in 9d 14h · Dec 25`), and `--json` carries them as `reset_credits`. ccmeter only
  shows them: redeeming one (`account/rateLimitResetCredit/consume`) is left to
  Codex. The rollout snapshot doesn't record them.
- **Gemini** — from the Antigravity CLI first: `agy usage --json` (agy 1.5.22+)
  reads quota with agy's own sign-in, which it also renews, and spends no agent
  turn or quota. It takes about 2 s, against well under a second for the other
  providers, so a run never waits for it while it has something else to show. An
  agy reading under 5 minutes old (kept in `~/.local/state/ccmeter/gemini.json`)
  is shown as is (`· read 2m ago`) unless one of its windows has reset since, and agy is asked again in the background once
  it is a minute old. Without one, ccmeter reads directly for this run and still
  asks agy in the background: it takes agy's OAuth token from the macOS Keychain
  (falling back to `~/.gemini/antigravity-cli/antigravity-oauth-token`; with
  `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`, only the file) and asks the endpoint
  `agy` itself reads quota from
  (`POST daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary`),
  which serves a consumer login's quota only to a User-Agent starting
  `antigravity/cli`, so ccmeter sends one that also names itself. When that can't
  be used either (no token, one about to expire, a refused call), the run shows
  the last reading of any age up to 30 minutes, or waits for agy. Models in a group
  share a 5h and a weekly window; the Gemini group always shows, and the Claude/GPT
  group Antigravity also serves shows once it has been used. When agy answers
  `usage --json` with neither the quota JSON nor one of its own errors, as an agy
  without the subcommand would, ccmeter runs `agy --output-format json -p /usage`
  instead; both share one 20-second limit. Unable to read its login (logged out, or
  the Keychain locked to it), agy 1.5.24 says "Please sign in" and exits; older agy,
  and possibly agy outside ssh, starts a Google sign-in that opens a browser tab and
  waits. ccmeter puts a stub `open` first on agy's `PATH` that catches that sign-in
  URL and stops `agy`. Either way it reports Gemini as not logged in, and `--check`
  counts it as unreadable. A Google Cloud (Workspace) sign-in reports per-model
  fractions with no 5h or weekly window, so ccmeter says to sign `agy` in with the
  Google AI plan account instead. The section is left out where `agy` isn't installed.

Every run appends its readings to `~/.local/state/ccmeter/history.jsonl`
(`$XDG_STATE_HOME` is honoured; `CCMETER_HISTORY` moves the file,
`CCMETER_NO_HISTORY=1` turns it off). Claude Code records tokens but never the
window percentages, so this is the only record of how they moved; `ccburn`
lines it up against the transcripts. Extra-usage credits are logged too, as the
running total the endpoint reports; it carries no reset time, so a total that
drops between readings marks the start of a new billing month. The file trims itself to the last 35 days
past 8MB. Runs take turns to write it, by a lock on the empty `history.jsonl.lock` beside it, so a trim
drops no other run's row, even if it is killed.

A reading taken through `ANTHROPIC_*` also records its `route`. There, `account` tells two
accounts at one address apart: a short hash of the credentials and of the organization the
reply names. Its key is random, made on first use, and stays in `history.jsonl.key`; the
credentials themselves are never written.

JSON output and new history rows use snake_case keys. History's `at_ms` and
`captured_at_ms` are Unix milliseconds. `resets_at` is ISO-8601 when provided. Weekly
windows in `--json` also carry `week_gone_pct`, how much of the week has passed: `pct`
well above it runs out early, well below it expires unspent. Plain output says the same
(`44% of week gone`) when it is piped or captured, for agents; a terminal doesn't show it.
`ccburn` also reads older history rows.

A plain or `--json` run exits 1 only when none of the picked providers could be
read, and 0 otherwise. To gate on quota, use `--check` (0 all under `--at`, 2 one
at or over it, 3 a provider unreadable). A Codex snapshot with a window that has
reset since it was taken counts as unreadable there: how full that window is now
isn't known. So does a Claude reply without a window, such as one with only credits. Without a provider flag, Gemini counts
only where `agy` is installed.

`CLAUDE_CONFIG_DIR` and `CODEX_HOME` are followed in all three tools: they read that
profile's login, sessions and settings instead of `~/.claude` and `~/.codex`. Claude
Code ties a login to `CLAUDE_CONFIG_DIR` as written, so the history keeps it that way as
`config_dir` (`null` when unset; for a relative one, `config_base` is the folder it starts
from), and `ccburn` uses only readings taken with the same one: write it the same way for
both. Rows from before `config_dir` was recorded don't say whose they are: `ccburn` shows
them as `unknown login` and takes no weekly reset from them. With
a relative one, Claude Code's own read finds a login in the Keychain but not one in a
file, which only the direct read sees.

## ctxmeter — context-window usage

```sh
ctxmeter                  # this session:  42%  ████░░░░░░  420k / 1000k
ctxmeter --all            # every session active in the last 24h
ctxmeter --all --since 1  # ...in the last hour (the live agents)
ctxmeter --session ID     # one specific session
ctxmeter --threshold 80   # exit 1 at/above 80% — for hooks and guards (--all: any session)
ctxmeter --json
```

**Which session?** Inside a session it reads `$CLAUDE_CODE_SESSION_ID`; a hook
passes `--transcript`. Both are exact, and a session with no transcript yet reads as
indeterminate. From a plain terminal neither exists, so
it falls back to the newest transcript for the current directory (walking up to
the repo root) — and *labels the row with the session it picked*, because with
several agents running that fallback is a guess. `--all` is the honest view:

```
  9b6977e9 dotfiles          23%  ██░░░░░░░░  232k / 1000k · just now
  70c8a3b7 runtime           77%  ████████░░  773k / 1000k · 3h ago
  188 session(s) idle >24h omitted (--since N)
```

Claude Code exposes no API for this, so `ctxmeter` reads the session transcript
and takes the newest main-thread assistant message's `usage` block:

    used = input_tokens + cache_creation_input_tokens + cache_read_input_tokens

Input-only, matching the `context_window.used_percentage` that Claude Code's own
statusLine reports, so `ctxmeter` agrees with `/context`. Reading the *newest*
message rather than the largest is what makes it survive compaction — after a
compact the prompt shrinks and `cache_read` drops with it. Between a compact and the
next reply there is no such message yet, so usage is indeterminate.

The window size appears nowhere in the transcript, so it comes from the model the
session recorded: 1M for the ones Claude Code runs that way by default (Fable, Mythos, Opus 4.7
and later, Sonnet 5 and later, Haiku 5.5, and any model it doesn't know; not with
`CLAUDE_CODE_DISABLE_1M_CONTEXT=1` in the environment or a settings file),
and for the others 200k, or 1M when the configured model is that one with a `[1m]`
suffix. `CLAUDE_CODE_MAX_CONTEXT_TOKENS` is followed where Claude Code follows it: for a
model it doesn't know, or with `DISABLE_COMPACT=1`. A gateway's own model id counts as the Claude
model that `modelOverrides`, or `behavesAs` in the user settings' `modelPicker`, ties it to. These variables are read from the
settings files, then from the environment, unless that belongs to another session. Settings are those of the project the session was started in (for a git
worktree, local ones come from the main checkout), wherever `ctxmeter` runs. It self-corrects when observed usage exceeds it. Override with `--limit` or
`CTXMETER_LIMIT`.

Exit status: `0` normal, `1` at/above `--threshold`, `2` usage indeterminate —
so a guard that cannot read usage fails closed rather than reading as idle. With
`--all --threshold`, `1` when any session is at it, else `2` when one is indeterminate
(named on stderr); a session with no reply yet doesn't count.

## ccburn — where the usage went

```sh
ccburn                       # since each provider's weekly window started
ccburn --since 6h            # or 2d, 1w, an ISO date (from local midnight)
ccburn --by model            # group by project (default), model or caller
ccburn --model fable         # only Fable calls: which projects ate the Fable cap
ccburn --timeline            # every hour, not just the five steepest
ccburn --codex --json        # one provider, machine-readable
ccburn --gemini --by model   # Antigravity usage by model
```

For each provider: spend grouped by project (worktrees and temp-dir review
checkouts folded into their repo), the top sessions with the first thing they
were asked, and the steepest hours.

- **Codex** rollouts record each turn's tokens next to the account-wide weekly
  percentage, so Codex spend is reported in real *weekly-window points*. Each
  rise is split across the turns since the previous rise, weighted by tokens
  (cached input at a tenth, output at four times fresh input). Codex reports
  whole points, which is why a rise is spread back to the last one rather than
  pinned on whatever ran just before the tick.
  Each rollout also names its ChatGPT account and plan, shown in the header
  (`Codex (pro · 0c55ea7a)`). With more than one account in the window, each
  account's meter is its own series: its rises go only to its own turns, and
  the header lists each account's weekly range. By default each account's calls count
  from the start of its own week. Turns that name no account (old rollouts, a gateway)
  take a share of the rises only when the scanned rollouts name no more than one account.
  An hour's `+N%` is what its turns caused; the `read` note beside it is what
  the snapshots taken in that hour said, which can lag the turns behind them.
  Alongside points, tokens are priced in USD at [OpenAI's standard API rates](https://developers.openai.com/api/docs/pricing)
  (as of 2026-12-28), an estimate for comparison with Claude, not subscription
  billing. Requests above 272,000 input tokens use long-context rates (2x input
  and cached input, 1.5x output); missing prompt sizes use short rates. Unknown
  models fall back to gpt-6.1-sol rates. Older compressed `*.jsonl.zst` rollouts
  are read alongside plain `*.jsonl`, and archived sessions alongside current ones, so
  archived days remain in the history.
- **Claude** transcripts carry tokens but no percentages, so Claude spend is
  priced at Anthropic's API rates: an estimate of each share, not the
  subscription's own accounting. A session's subagents roll into its row. With
  `ccmeter` history on disk, each hour also shows what the 5h and weekly windows
  read, and the default window starts at the weekly reset (the earliest one, when a
  gateway is metered besides the login; an hour then shows each one's readings by
  name, and by credentials and `account` where one gateway has several); without it, the last
  7 days.
- **Gemini** reads step usage and model names from local Antigravity CLI and
  desktop conversation databases under `~/.gemini/antigravity-cli` and
  `~/.gemini/antigravity`. It uses the recorded conversation workspace as the
  project and opens temporary SQLite copies, including WAL sidecars. Each
  weekly rise in `ccmeter` history is split by tokens between calls since the
  previous sample in the same quota group. Claude and GPT calls made through
  Antigravity count under Gemini's “Claude and GPT models” group. Shares use
  attributed weekly points when available and tokens otherwise. The USD
  estimate uses [Google's published Gemini API rates](https://ai.google.dev/gemini-api/docs/pricing)
  for models with verified prices. Rows with any unpriced usage show tokens and
  points.
- Sessions that run a GPT model through a gateway (Claude Code with
  `--model gpt-…` behind a proxy) log to Claude transcripts but spend Codex
  quota, so they count under Codex, with the same API-rate USD estimate.

JSON uses snake_case.
`generated_at` is ISO-8601. `since_ms`, `from_ms`, `to_ms` and `hour_ms`
are Unix milliseconds. The keys `range.from` and `range.to` are percentages.

JSON totals, groups, sessions and hours include `usd` where priced. The
`cost` field is API-rate dollars for Claude, weighted tokens for Codex and
total tokens including cached input for Gemini. Gemini also includes a
`usage` breakdown with the same fields as Antigravity's stream JSON. Its
`total_tokens` excludes cached input, and `output_tokens` includes thinking.
`weekly_groups` lists Gemini's sampled weekly ranges and attributed points per
quota group.

Only this machine's logs are read: usage from other machines, or from the
Codex and Claude apps, shows up in Codex's percentage but not in its sessions.

## Layout

```
bin/ccmeter        sh shim: exec bun (preferred) or node against src/
bin/ctxmeter
bin/ccburn
src/
  lib/creds.ts     locate Claude / Codex / agy credentials (Keychain and local files)
  lib/antigravity.ts  read local Antigravity conversation usage and workspaces
  lib/dirs.ts      Claude Code's and Codex's directories, and their overrides
  lib/format.ts    color, utilization bars, percent / reset-time / money formatting
  lib/history.ts   the readings log ccmeter appends and ccburn reads
  lib/sqlite.ts    bun's or node's SQLite
  lib/walk.ts      find/read *.jsonl and *.jsonl.zst (no bun Glob, so node works too)
  ccmeter.ts       subscription usage
  ctxmeter.ts      context-window usage
  ccburn.ts        where the usage went
setup.sh           symlinks the shims into $BIN_DIR (default ~/.local/bin)
```

## Caveats

Both tools read undocumented surfaces — an unversioned OAuth endpoint, the
CLIs' experimental control requests (Claude Code's `get_usage`, Codex's
app-server), and on-disk transcript/rollout formats. Anthropic and OpenAI can change either
without notice, and a change will show up here as wrong numbers or a clean
failure, not a deprecation warning. Treat the output as a good estimate, not a
billing record.

## License

MIT
