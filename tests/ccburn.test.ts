import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DAY, HOUR, iso, lines, sandbox, type Sandbox } from "./sandbox.ts";

const now = Date.now();

const claudeCall = (id: string, t: number, model: string, usage: object) =>
  ({ type: "assistant", sessionId: id, timestamp: iso(t), message: { id, model, usage } });

/** A rollout whose turns each add 1M input tokens, read at a weekly percentage. */
const rollout = (model: string, turns: [t: number, pct: number][]) =>
  lines(
    { type: "session_meta", payload: { creator_account_id: "test" } },
    { type: "turn_context", payload: { model } },
    ...turns.map(([t, pct], i) => ({
      type: "event_msg",
      timestamp: iso(t),
      payload: {
        type: "token_count",
        info: { total_token_usage: { input_tokens: (i + 1) * 1e6 }, last_token_usage: { input_tokens: 1000 } },
        rate_limits: { plan_type: "pro", primary: { window_minutes: 10080, used_percent: pct, resets_at: Math.floor((now + DAY) / 1000) } },
      },
    })),
  );

const report = async (tool: Sandbox["tool"], args: string[], env = {}) => {
  const { code, out, err } = await tool("ccburn", [...args, "--json"], env);
  expect([code, err]).toEqual([0, ""]);
  return JSON.parse(out);
};
const usdBy = (groups: { key: string; usd: number }[]) => Object.fromEntries(groups.map((g) => [g.key, +g.usd.toFixed(4)]));

test.concurrent("Codex models and Haiku 5.5 are priced at their own rates", () =>
  sandbox(async ({ put, tool }) => {
    for (const m of ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6-astra", "gpt-6.2-sol", "gpt-6.1-terra"])
      await put(`.codex/sessions/${m}.jsonl`, rollout(m, [[now - HOUR, 1]]));
    await put(".claude/projects/p/s.jsonl", lines(
      claudeCall("a", now - HOUR, "claude-haiku-5-5", { input_tokens: 100_000, output_tokens: 10_000 }),
      claudeCall("b", now - HOUR, "claude-haiku-4-5", { input_tokens: 100_000, output_tokens: 10_000 }),
    ));
    const { codex, claude } = await report(tool, ["--claude", "--codex", "--by", "model"]);
    expect(usdBy(codex.groups)).toEqual({ "gpt-6.3-astra": 8, "gpt-6.2-astra": 8, "gpt-6-astra": 10, "gpt-6.2-sol": 2, "gpt-6.1-terra": 1 });
    expect(usdBy(claude.groups)).toEqual({ "claude-haiku-5-5": 0.015, "claude-haiku-4-5": 0.15 });
    // Above 100K input tokens, cache included, the whole request costs 5x.
    await put(".claude/projects/p/s.jsonl", lines(claudeCall("c", now - HOUR, "claude-haiku-5-5", { input_tokens: 50_000, cache_read_input_tokens: 100_000, output_tokens: 10_000 })));
    expect(usdBy((await report(tool, ["--claude", "--by", "model"])).claude.groups)).toEqual({ "claude-haiku-5-5": 0.055 });
  }));

test.concurrent("--since with a bare date starts at local midnight", () =>
  sandbox(async ({ tool }) => {
    for (const TZ of ["America/Los_Angeles", "Asia/Kolkata"]) {
      const { claude } = await report(tool, ["--claude", "--since", "2026-12-20"], { TZ });
      expect(iso(claude.since_ms)).toBe(TZ === "Asia/Kolkata" ? "2026-12-19T18:30:00.000Z" : "2026-12-20T08:00:00.000Z");
    }
  }));

test.concurrent("a Codex rise that spans --since is shared with the calls before it", () =>
  sandbox(async ({ put, tool }) => {
    await put(".codex/sessions/r.jsonl", rollout("gpt-6.1-sol", [[now - 60 * HOUR, 20], [now - 50 * HOUR, 20], [now - HOUR, 22]]));
    const { codex } = await report(tool, ["--codex", "--since", "2h"]);
    expect([codex.total.calls, codex.total.points]).toEqual([1, 1]);
  }));

test.concurrent("archived Codex sessions count, once; CODEX_HOME and CLAUDE_CONFIG_DIR are followed", () =>
  sandbox(async ({ home, put, tool }) => {
    const turns = rollout("gpt-6.1-sol", [[now - 2 * HOUR, 1], [now - HOUR, 3]]);
    await put("codex/archived_sessions/a.jsonl", turns);
    await put("codex/archived_sessions/b.jsonl", turns);
    await put("codex/sessions/2026/b.jsonl", turns);
    await put("claude/projects/p/s.jsonl", lines(claudeCall("a", now - HOUR, "claude-opus-5-6", { input_tokens: 1e6 })));
    const { codex, claude } = await report(tool, ["--claude", "--codex"], { CODEX_HOME: join(home, "codex"), CLAUDE_CONFIG_DIR: join(home, "claude") });
    expect([codex.total.calls, codex.groups[0].sessions, claude.total.calls]).toEqual([4, 2, 1]);
  }));

test.concurrent("Claude's week starts at the earliest of the login's and each gateway's, not the last one read", () =>
  sandbox(async ({ put, tool }) => {
    const login = now + DAY;
    await put("state/ccmeter/history.jsonl", lines(
      { at_ms: now - 2 * HOUR, claude: { weekly: { pct: 60, resets_at: iso(login) } } },
      { at_ms: now - HOUR, claude: { route: { base_url: "http://gateway", auth: "bearer" }, weekly: { pct: 5, resets_at: iso(now + 6.5 * DAY) } } },
    ));
    const { claude } = await report(tool, ["--claude"]);
    expect([claude.since_ms, claude.since_why]).toEqual([login - 7 * DAY, "weekly window"]);
  }));

test.concurrent("a relative CLAUDE_CONFIG_DIR is a different profile in each directory", () =>
  sandbox(async ({ home, put, tool }) => {
    const reset: Record<string, number> = { a: now + 6 * DAY, b: now + DAY };
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) =>
      Response.json({ seven_day: { utilization: 20, resets_at: iso(reset[r.headers.get("authorization")!.slice(7)]!) } }) });
    try {
      // Started elsewhere, the CLI sees a signed-out profile; its answer must not stand.
      await put("bin/claude", `#!/bin/sh
[ -f "$CLAUDE_CONFIG_DIR/.credentials.json" ] && exit 1
read -r line
echo '${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "ccmeter-initialize", response: { account: { tokenSource: "none" } } } })}'
`, 0o755);
      await put("bin/codex", "#!/bin/sh\nsleep 0.5\n", 0o755);
      const env = { CLAUDE_CONFIG_DIR: "profile", CCMETER_CLAUDE_USAGE_URL: server.url.href };
      for (const dir of ["a", "b"]) {
        await put(`${dir}/profile/.credentials.json`, JSON.stringify({ claudeAiOauth: { accessToken: dir } }));
        const { out } = await tool("ccmeter", ["--claude", "--codex", "--json"], env, join(home, dir));
        expect(JSON.parse(out).claude.via).toBe("api");
      }
      for (const dir of ["a", "b"]) {
        const { out } = await tool("ccburn", ["--claude", "--json"], env, join(home, dir));
        expect(JSON.parse(out).claude.since_ms).toBe(reset[dir]! - 7 * DAY);
      }
    } finally {
      server.stop(true);
    }
  }));

test.concurrent("Claude's week is that of the profile reported on, as ccmeter recorded it", () =>
  sandbox(async ({ home, put, tool }) => {
    const other = join(home, "other");
    const resets: Record<string, number> = { default: now + 6 * DAY, other: now + DAY };
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) =>
      Response.json({ seven_day: { utilization: 20, resets_at: iso(resets[r.headers.get("authorization")!.slice(7)]!) } }) });
    try {
      for (const [dir, accessToken] of [["other", "other"], [".claude", "default"]] as const) {
        await put(`${dir}/.credentials.json`, JSON.stringify({ claudeAiOauth: { accessToken } }));
        const env: Record<string, string> = { CCMETER_CLAUDE_USAGE_URL: server.url.href };
        expect((await tool("ccmeter", ["--claude", "--check"], dir === "other" ? { ...env, CLAUDE_CONFIG_DIR: other } : env)).code).toBe(0);
      }
      const since = async (env = {}) => (await report(tool, ["--claude"], env)).claude.since_ms;
      expect(await since({ CLAUDE_CONFIG_DIR: other })).toBe(resets.other! - 7 * DAY);
      expect(await since()).toBe(resets.default! - 7 * DAY);
      const rows = (await readFile(join(home, "state/ccmeter/history.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
      expect(rows.map((r) => Object.keys(r.claude).sort().join(" "))).toEqual(["config_dir weekly", "weekly"]);
    } finally {
      server.stop(true);
    }
  }));
