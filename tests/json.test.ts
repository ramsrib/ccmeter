import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const keys = (value: object, fields: string) => expect(Object.keys(value).sort()).toEqual(fields.split(" ").sort());
const at = Math.floor(Date.now() / 1000) * 1000 - 10_000;
const reset = new Date(at + 3600_000).toISOString();

async function fixture(run: (home: string, put: (path: string, data: string) => Promise<void>,
  cli: (tool: string, ...args: string[]) => Promise<string>) => Promise<void>, url?: string) {
  const home = await mkdtemp(join(tmpdir(), "ccmeter-test-"));
  const put = async (path: string, data: string) => {
    const dest = join(home, path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, data);
  };
  const cli = async (tool: string, ...args: string[]) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src", tool + ".ts"), ...args], {
      env: { HOME: home, PATH: home, XDG_STATE_HOME: home, CCMETER_HISTORY: join(home, "history.jsonl"),
        CCMETER_CODEX_DAEMON: "0", CCMETER_GEMINI_DIRECT: "0", ANTHROPIC_BASE_URL: url,
        ANTHROPIC_API_KEY: url ? "fixture" : undefined },
      stdout: "pipe", stderr: "pipe",
    });
    const [status, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    expect([status, stderr]).toEqual([0, ""]);
    return stdout.trim();
  };
  try {
    await put(".codex/sessions/rollout.jsonl", [
      { type: "session_meta", payload: { creator_account_id: "test" } },
      { type: "turn_context", payload: { model: "gpt-6.1-sol" } },
      { type: "event_msg", timestamp: new Date(at).toISOString(), payload: { type: "token_count",
        info: { total_token_usage: { input_tokens: 50, output_tokens: 10 } },
        rate_limits: { plan_type: "pro", secondary: { window_minutes: 10080, used_percent: 10, resets_at: Date.parse(reset) / 1000 } } } },
    ].map((row) => JSON.stringify(row)).join("\n"));
    await run(home, put, cli);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("ccmeter JSON and history keys", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { headers: {
    "anthropic-ratelimit-unified-5h-utilization": "0.25",
    "anthropic-ratelimit-unified-5h-reset": String(Date.parse(reset) / 1000),
    "anthropic-ratelimit-unified-7d_oi-utilization": "0.2",
  } }) });
  try {
    await fixture(async (home, put, cli) => {
      await put("ccmeter/gemini.json", JSON.stringify({
        ok: true, capturedAt: at, via: "agy", groups: [{ name: "Gemini Models", weekly: { pct: 12, resetsAt: null } }],
      }));
      const json = JSON.parse(await cli("ccmeter", "--json"));
      const row = JSON.parse(await readFile(join(home, "history.jsonl"), "utf8"));
      keys(json, "generated_at claude codex gemini");
      keys(row, "at_ms claude codex gemini");
      keys(json.claude, "ok route five_hour scoped");
      keys(json.codex, "ok captured_at_ms plan weekly");
      keys(json.gemini, "ok captured_at_ms via groups live");
      keys(row.claude, "config_dir route five_hour scoped");
      expect(row.claude.config_dir).toBeNull();
      keys(row.codex, "captured_at_ms weekly");
      keys(row.gemini, "captured_at_ms groups");
      for (const value of [json, row]) {
        keys(value.claude.route, value === json ? "base_url auth" : "base_url auth account"); // history only
        expect(value.claude.route.auth).toBe("api_key");
        keys(value.claude.five_hour, "pct resets_at");
        keys(value.claude.scoped[0], "label group window");
        keys(value.claude.scoped[0].window, "pct");
        keys(value.codex.weekly, value === json ? "pct resets_at week_gone_pct" : "pct resets_at"); // --json only
        expect(value.codex.weekly.resets_at).toBe(reset);
        keys(value.gemini.groups[0], "name weekly");
        keys(value.gemini.groups[0].weekly, "pct");
      }
      await rm(join(home, "history.jsonl"));
      await mkdir(join(home, "history.jsonl"));
      expect(await cli("ccmeter", "--check")).toBe("ok (all under 85%)");
    }, server.url.origin);
  } finally {
    server.stop(true);
  }
});

// Minimal Antigravity conversation with one billable request.
function wire(field: number, value: number | number[]): number[] {
  const vint = (n: number): number[] => n < 128 ? [n] : [128 + n % 128, ...vint(Math.floor(n / 128))];
  return typeof value === "number" ? [...vint(field * 8), ...vint(value)]
    : [...vint(field * 8 + 2), ...vint(value.length), ...value];
}

test("ccburn JSON keys for Claude, Codex and Gemini", () => fixture(async (home, put, cli) => {
  await put(".claude/projects/p/s.jsonl", JSON.stringify({
    type: "assistant", sessionId: "claude", timestamp: new Date(at).toISOString(),
    message: { id: "message", model: "claude-sonnet", usage: { input_tokens: 50, output_tokens: 10 } },
  }));
  const dir = join(home, ".gemini/antigravity-cli/conversations");
  await mkdir(dir, { recursive: true });
  const db = new Database(join(dir, "s.db"));
  db.run("CREATE TABLE gen_metadata (data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB)");
  db.run("INSERT INTO gen_metadata VALUES (?)", Buffer.from(wire(1, [
    ...wire(3, 1), ...wire(19, [...Buffer.from("gemini-4-neon")]),
  ])));
  db.run("INSERT INTO steps VALUES (0, ?)", Buffer.from([
    ...wire(7, wire(1, at / 1000)), ...wire(9, [...wire(1, 1), ...wire(2, 50), ...wire(3, 10)]),
  ]));
  db.close();
  await put("history.jsonl", [
    { at, claude: { fiveHour: { pct: 8 } } },
    { at_ms: at, claude: { five_hour: { pct: 9 } }, gemini: { captured_at_ms: at,
      groups: [{ name: "Gemini Models", weekly: { pct: 12, resets_at: reset } }] } },
  ].map((row) => JSON.stringify(row)).join("\n"));

  const json = JSON.parse(await cli("ccburn", "--claude", "--codex", "--gemini", "--since", "1d", "--json"));
  keys(json, "generated_at claude codex gemini");
  const report = "provider since_ms since_why total groups sessions hours";
  keys(json.claude, report);
  keys(json.codex, report + " range accounts");
  keys(json.gemini, report + " weekly_groups");
  keys(json.gemini.weekly_groups[0], "name range points");
  keys(json.gemini.weekly_groups[0].range, "from to");
  keys(json.codex.accounts[0], "id plan range");
  for (const provider of [json.claude, json.codex, json.gemini]) {
    const amount = "cost usd points" + (provider === json.gemini ? " usage" : "");
    keys(provider.total, amount + " calls");
    keys(provider.groups[0], amount + " key share calls sessions");
    keys(provider.sessions[0], amount + " id from_ms to_ms model project caller prompt");
    keys(provider.hours[0], amount + " hour_ms readings");
  }
  keys(json.gemini.total.usage, "input_tokens output_tokens thinking_tokens cache_read_tokens total_tokens");
}));

// agy 1.5.22+ answers `agy usage --json`; older agy only `-p /usage`, with the same envelope.
test("ccmeter reads Gemini quota from agy usage, the older -p /usage, and agy's errors", () =>
  fixture(async (home, put, cli) => {
    const usage = JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Gemini Models",
      buckets: [{ window: "weekly", remaining_fraction: 0.75, reset_time: reset }, { window: "5h", remaining_fraction: 1,
        reset_time: "1970-01-01T00:00:00Z" }] }] } } });
    const NEW = "[usage][--json]", OLD = "[--output-format][json][-p=/usage]";
    // Each stub logs its arguments, so the test sees every launch and what it was asked.
    await put("open", `#!/bin/sh\necho "$*" >> "$HOME/open.calls"\n`);
    await Bun.spawn(["chmod", "+x", join(home, "open")]).exited;
    const agy = async (script: string) => {
      await put("agy", `#!/bin/sh\nprintf '[%s]' "$@" >> "$HOME/agy.calls"; echo >> "$HOME/agy.calls"\n${script}\n`);
      await Bun.spawn(["chmod", "+x", join(home, "agy")]).exited;
      await rm(join(home, "ccmeter"), { recursive: true, force: true });
      await rm(join(home, "agy.calls"), { force: true });
      // --codex too: its fixture snapshot always reads, so a Gemini error still exits 0.
      const gemini = JSON.parse(await cli("ccmeter", "--codex", "--gemini", "--json")).gemini;
      return { gemini, calls: (await readFile(join(home, "agy.calls"), "utf8")).trim().split("\n") };
    };
    const ok = { name: "Gemini Models", five_hour: { pct: 0 }, weekly: { pct: 25, resets_at: reset, week_gone_pct: 99 } };
    const cases: [string, string[], (g: any) => void][] = [
      [`[ "$#" = 2 ] && [ "$1" = usage ] && [ "$2" = --json ] && printf '%s' '${usage}' && exit 0; exit 9`, [NEW], (g) => expect(g.groups).toEqual([ok])],
      // Older agy: help text on stdout, or an unknown-command error, then -p /usage.
      [`[ "$1" = usage ] && { echo "Usage of agy:"; exit 0; }; [ "$#" = 3 ] && [ "$3" = -p=/usage ] && printf '%s' '${usage}'`, [NEW, OLD],
        (g) => expect(g.groups).toEqual([ok])],
      [`[ "$1" = usage ] && { echo 'Error: unknown command "usage"' >&2; exit 2; }; [ "$#" = 3 ] && [ "$3" = -p=/usage ] && printf '%s' '${usage}'`,
        [NEW, OLD], (g) => expect(g.groups).toEqual([ok])],
      [`echo "Error: no quota summary is available for this account" >&2; exit 1`, [NEW],
        (g) => expect(g.error).toContain("Google AI plan account")],
      [`echo "Error: Please sign in to view account usage." >&2; exit 1`, [NEW], (g) => expect(g.error).toContain("not logged in")],
      // Not a sign-in problem, so agy's own words are shown.
      [`[ "$1" = usage ] && exit 3; echo "Error: authentication service unavailable" >&2; exit 1`, [NEW, OLD],
        (g) => expect(g.error).toBe("agy /usage: authentication service unavailable")],
      // The other way round: -p says nothing, so what `agy usage` said is kept.
      [`[ "$1" = usage ] && { echo "Error: authentication service unavailable" >&2; exit 1; }; exit 3`, [NEW, OLD],
        (g) => expect(g.error).toBe("agy usage: authentication service unavailable")],
      // A browser sign-in is caught by the guard's open: agy is stopped, not left waiting.
      [`open "https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google"; /bin/sleep 30`, [NEW],
        (g) => expect(g.error).toContain("not logged in")],
      // Any other open reaches the real one, also with a directory ahead of the guard
      // (agy puts its bin there for the commands it runs); the guard once re-ran itself forever.
      [`PATH="$HOME/agy-bin:$PATH:/usr/bin:/bin" open passthrough; printf '%s' '${usage}'`, [NEW],
        (g) => expect(g.groups).toEqual([ok])],
      // JSON that isn't the usage envelope doesn't count as an answer.
      [`[ "$1" = usage ] && { printf '%s' '{"status":"SUCCESS"}'; exit 0; }; printf '%s' '${usage}'`, [NEW, OLD],
        (g) => expect(g.groups).toEqual([ok])],
    ];
    for (const [script, calls, check] of cases) {
      const run = await agy(script);
      expect(run.calls).toEqual(calls);
      check(run.gemini);
    }
    // Only the passthrough case reached the real open; the sign-in URL never did.
    expect((await readFile(join(home, "open.calls"), "utf8")).trim()).toBe("passthrough");
  }));
