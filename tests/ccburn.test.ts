import { expect, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { DAY, HOUR, iso, lines, sandbox, type Sandbox } from "./sandbox.ts";

const now = Date.now();

const claudeCall = (id: string, t: number, model: string, usage: object) =>
  ({ type: "assistant", sessionId: id, timestamp: iso(t), message: { id, model, usage } });

/** A rollout whose turns each add 1M input tokens, read at a weekly percentage. */
const rollout = (model: string, turns: [t: number, pct: number][], account = "test", reset = now + DAY) =>
  lines(
    { type: "session_meta", payload: { creator_account_id: account } },
    { type: "turn_context", payload: { model } },
    ...turns.map(([t, pct], i) => ({
      type: "event_msg",
      timestamp: iso(t),
      payload: {
        type: "token_count",
        info: { total_token_usage: { input_tokens: (i + 1) * 1e6 }, last_token_usage: { input_tokens: 1000 } },
        rate_limits: { plan_type: "pro", primary: { window_minutes: 10080, used_percent: pct, resets_at: Math.floor(reset / 1000) } },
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
      { at_ms: now - 2 * HOUR, claude: { config_dir: null, weekly: { pct: 60, resets_at: iso(login) } } },
      { at_ms: now - HOUR, claude: { config_dir: null, route: { base_url: "http://gateway", auth: "bearer" }, weekly: { pct: 5, resets_at: iso(now + 6.5 * DAY) } } },
    ));
    const { claude } = await report(tool, ["--claude"]);
    expect([claude.since_ms, claude.since_why]).toEqual([login - 7 * DAY, "weekly window"]);
  }));

test.concurrent("each CLAUDE_CONFIG_DIR is its own login: one relative path in two places, two spellings of one place", () =>
  sandbox(async ({ home, put, tool }) => {
    const reset: Record<string, number> = { a: now + 6 * DAY, b: now + DAY, c: now + 3 * DAY, d: now + 4 * DAY };
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) =>
      Response.json({ seven_day: { utilization: 20, resets_at: iso(reset[r.headers.get("authorization")!.slice(7)]!) } }) });
    try {
      const logins = [["a", "a", "profile"], ["b", "b", "profile"], ["c", "a", join(home, "a/profile")], ["d", "a", `${home}/a/./profile`]] as const;
      const env = (dir: string) => ({ CLAUDE_CONFIG_DIR: dir, CCMETER_CLAUDE_USAGE_URL: server.url.href });
      for (const [token, cwd, dir] of logins) {
        await put(`${cwd}/profile/.credentials.json`, JSON.stringify({ claudeAiOauth: { accessToken: token } }));
        expect((await tool("ccmeter", ["--claude", "--check"], env(dir), join(home, cwd))).code).toBe(0);
      }
      const since = await Promise.all(logins.map(async ([, cwd, dir]) =>
        JSON.parse((await tool("ccburn", ["--claude", "--json"], env(dir), join(home, cwd))).out).claude.since_ms));
      expect(since).toEqual(logins.map(([token]) => reset[token]! - 7 * DAY));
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
      expect(rows.map((r) => Object.keys(r.claude).sort().join(" "))).toEqual(["config_dir weekly", "config_dir weekly"]);
    } finally {
      server.stop(true);
    }
  }));

test.concurrent("a Claude reading from before logins were recorded sets no week, and its hours say so", () =>
  sandbox(async ({ put, tool }) => {
    const other = { at_ms: now - HOUR, claude: { weekly: { pct: 40, resets_at: iso(now + 6 * DAY + 20 * HOUR) } } };
    const calls = lines(claudeCall("a", now - 3 * DAY, "claude-opus-5-6", { input_tokens: 1e6 }), claudeCall("b", now - HOUR, "claude-opus-5-6", { input_tokens: 1e6 }));
    await put(".claude/projects/p/s.jsonl", calls);
    await put("state/ccmeter/history.jsonl", lines(other));
    const { claude } = await report(tool, ["--claude"]);
    expect([claude.total.calls, claude.since_why]).toEqual([2, "last 7 days"]);
    expect(claude.hours.at(-1).readings).toBe("read unknown login weekly 40%");
  }));

test.concurrent("each account in an hour gets its own Claude range", () =>
  sandbox(async ({ put, tool }) => {
    const t = Math.floor(now / HOUR) * HOUR - HOUR;
    const row = (min: number, pct: number, route?: object) => ({ at_ms: t + min * 60_000, claude: { config_dir: null, route, weekly: { pct, resets_at: iso(now + DAY) } } });
    const gateway = { base_url: "http://gateway:8080", auth: "bearer" };
    await put(".claude/projects/p/s.jsonl", lines(claudeCall("a", t + 60_000, "claude-opus-5-6", { input_tokens: 1e6 })));
    const read = async () => (await report(tool, ["--claude"])).claude.hours[0].readings;
    await put("state/ccmeter/history.jsonl", lines(row(1, 80), row(2, 5, gateway), row(3, 82)));
    expect(await read()).toBe("read login weekly 80→82%, via gateway:8080 weekly 5%");
    // One gateway, two kinds of credentials: two accounts.
    await put("state/ccmeter/history.jsonl", lines(row(1, 80, { ...gateway, auth: "api_key" }), row(2, 5, gateway), row(3, 6, gateway)));
    expect(await read()).toBe("read via http://gateway:8080 (api_key) weekly 80%, via http://gateway:8080 (bearer) weekly 5→6%");
    await put("state/ccmeter/history.jsonl", lines(row(1, 80), row(3, 82)));
    expect(await read()).toBe("read weekly 80→82%");
  }));

test.concurrent("two accounts at one gateway get a range each, told apart by credential or by the organization replying", () =>
  sandbox(async ({ home, put, tool }) => {
    const pct: Record<string, number> = { "secret-a": 80, "secret-b": 5, "secret-c": 30 };
    let calls = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => {
      const token = r.headers.get("authorization")!.slice(7);
      const org = token === "secret-c" ? `org-${calls++ % 2}` : "org"; // c's gateway picks between two accounts
      return new Response(null, { headers: {
        "anthropic-organization-id": org,
        "anthropic-ratelimit-unified-7d-utilization": String((pct[token]! + (org === "org-1" ? 40 : 0)) / 100),
        "anthropic-ratelimit-unified-7d-reset": String(Math.floor((now + DAY) / 1000)),
      } });
    } });
    const history = "state/ccmeter/history.jsonl";
    const t = Math.floor(now / HOUR) * HOUR - HOUR;
    await put(".claude/projects/p/s.jsonl", lines(claudeCall("a", t + 60_000, "claude-opus-5-6", { input_tokens: 1e6 })));
    const read = async (...tokens: string[]) => {
      await put(history, "");
      for (const token of tokens)
        expect((await tool("ccmeter", ["--claude", "--check"], { ANTHROPIC_BASE_URL: server.url.origin, ANTHROPIC_AUTH_TOKEN: token })).code).toBe(0);
      const text = await readFile(join(home, history), "utf8");
      expect(text).not.toMatch(/secret|org-?/);
      await put(history, lines(...text.trim().split("\n").map((l, i) => ({ ...JSON.parse(l), at_ms: t + i })))); // all in the call's hour
      return (await report(tool, ["--claude"])).claude.hours[0].readings.replace(/bearer [0-9a-f]{8}/g, "bearer #");
    };
    try {
      const at = `via ${server.url.origin} (bearer #) weekly`;
      expect(await read("secret-a", "secret-b", "secret-a")).toBe(`read ${at} 80%, ${at} 5%`);
      expect(await read("secret-c", "secret-c", "secret-c")).toBe(`read ${at} 30%, ${at} 70%`);
      expect(await read("secret-a", "secret-a")).toBe("read weekly 80%");
      expect((await stat(join(home, `${history}.key`))).mode & 0o777).toBe(0o600);
    } finally {
      server.stop(true);
    }
  }));

test.concurrent("each Codex account's calls and range start at its own week", () =>
  sandbox(async ({ put, tool }) => {
    await put(".codex/sessions/a.jsonl", rollout("gpt-6.1-sol", [[now - 5 * DAY, 1], [now - 4 * DAY, 3]], "first", now + DAY));
    // The second account's week began a day ago; the 40% is its last one's.
    await put(".codex/sessions/b.jsonl", rollout("gpt-6.1-sol", [[now - 3 * DAY, 20], [now - 2 * DAY, 40]], "second", now - DAY));
    await put(".codex/sessions/c.jsonl", rollout("gpt-6.1-sol", [[now - 3 * HOUR, 0], [now - 2 * HOUR, 5]], "second", now + 6 * DAY));
    const { codex } = await report(tool, ["--codex"]);
    expect([codex.total.calls, codex.total.points, codex.since_ms]).toEqual([4, 7, Math.floor((now + DAY) / 1000) * 1000 - 7 * DAY]);
    expect(codex.accounts.map((a: any) => [a.id, a.range.from, a.range.to])).toEqual([["first", 1, 3], ["second", 0, 5]]);
    expect((await report(tool, ["--codex", "--since", "7d"])).codex.total.calls).toBe(6); // an explicit start is everyone's
  }));

test.concurrent("an account with nothing in its own week adds nothing to another's range", () =>
  sandbox(async ({ put, tool }) => {
    const t = Math.floor(now / HOUR) * HOUR - 30 * HOUR;
    await put(".codex/sessions/a.jsonl", rollout("gpt-6.1-sol", [[t + 60_000, 10], [t + 180_000, 12]], "current", now + DAY));
    await put(".codex/sessions/b.jsonl", rollout("gpt-6.1-sol", [[t + 240_000, 82]], "expired", now - DAY));
    const { codex } = await report(tool, ["--codex"]);
    expect([codex.total.calls, codex.range, codex.accounts.map((a: any) => a.id)]).toEqual([2, { from: 10, to: 12 }, ["current"]]);
    expect(codex.hours.map((h: any) => h.readings)).toEqual(["read weekly 10→12%"]);
    // Nor does an old rollout that doesn't say which of the two it was.
    await put(".codex/sessions/c.jsonl", rollout("gpt-6.1-sol", [[t + 90_000, 91], [t + 200_000, 91]], "", now + DAY));
    const old = (await report(tool, ["--codex"])).codex;
    expect([old.total.calls, old.total.points, old.range]).toEqual([4, 2, { from: 10, to: 12 }]);
    expect(old.hours.map((h: any) => h.readings)).toEqual(["read weekly 10→12%"]);
  }));

test.concurrent("Codex rollouts that name no account are placed only when it can be one account's", () =>
  sandbox(async ({ put, tool }) => {
    const min = (n: number) => now - n * 60_000;
    await put(".codex/sessions/x.jsonl", rollout("gpt-6.1-sol", [[min(40), 10], [min(20), 12]], ""));
    await put(".codex/sessions/y.jsonl", rollout("gpt-6.1-sol", [[min(30), 12], [min(10), 14]], ""));
    const read = async () => {
      const { codex } = await report(tool, ["--codex", "--since", "1h"]);
      expect([codex.total.calls, codex.total.usd > 0]).toEqual([4, true]);
      return [codex.total.points, codex.range, codex.accounts.map((a: any) => a.id), codex.hours.some((h: any) => h.readings)];
    };
    expect(await read()).toEqual([4, { from: 10, to: 14 }, [], true]);
    // The only account known, though it named itself just before the report starts.
    await put(".codex/sessions/a.jsonl", rollout("gpt-6.1-sol", [[now - 3 * HOUR, 9]], "first"));
    expect(await read()).toEqual([5, { from: 10, to: 14 }, ["first"], true]);
    // Either of two, neither of which named itself in the report: on no meter.
    await put(".codex/sessions/b.jsonl", rollout("gpt-6.1-sol", [[now - 2 * HOUR, 80]], "second"));
    expect(await read()).toEqual([0, undefined, [], false]);
    expect((await tool("ccburn", ["--codex", "--since", "1h"])).code).toBe(0);
  }));

test.concurrent("a Codex account that hasn't run since its week began has nothing in it", () =>
  sandbox(async ({ put, tool }) => {
    await put(".codex/sessions/a.jsonl", rollout("gpt-6.1-sol", [[now - 3 * DAY, 20]], "only", now - DAY));
    const { codex } = await report(tool, ["--codex"]);
    expect([codex.total.calls, codex.since_why]).toEqual([0, "weekly window"]);
  }));
