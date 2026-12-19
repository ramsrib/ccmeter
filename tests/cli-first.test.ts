import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Each provider is asked through its own CLI first, and the direct reads stand in
// only where that costs the run no time. These tests put stand-in CLIs on PATH
// and a stand-in server behind the direct reads.

const keys = (value: object, fields: string) => expect(Object.keys(value).sort()).toEqual(fields.split(" ").sort());
const reset = new Date(Date.now() + 3600_000).toISOString();

const weekly = (pct: number) => ({ utilization: pct, resets_at: reset });
const LIMITS_PAYLOAD = {
  five_hour: null,
  seven_day: weekly(30),
  limits: [{ kind: "weekly_scoped", group: "weekly", percent: 20, resets_at: reset, scope: { model: { display_name: "Fable" } } }],
  extra_usage: { is_enabled: false },
};
const MODEL_SCOPED_PAYLOAD = {
  five_hour: weekly(10),
  seven_day: weekly(30),
  model_scoped: [{ display_name: "Fable", utilization: 20, resets_at: reset }],
};

interface Env {
  home: string;
  put: (path: string, data: string, mode?: number) => Promise<void>;
  run: (args: string[], env?: Record<string, string | undefined>) => Promise<{ stdout: string; ms: number }>;
}

async function withHome(body: (e: Env) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "ccmeter-cli-test-"));
  const put = async (path: string, data: string, mode?: number) => {
    const dest = join(home, path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, data, mode ? { mode } : undefined);
  };
  const run = async (args: string[], env: Record<string, string | undefined> = {}) => {
    const started = performance.now();
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/ccmeter.ts"), ...args], {
      // PATH is the fixture home and /bin (for the stubs' sh): no real claude, codex, agy or security.
      env: { HOME: home, PATH: `${home}:/bin`, XDG_STATE_HOME: home, CCMETER_NO_HISTORY: "1", CCMETER_CODEX_DAEMON: "0", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    expect(stderr).toBe("");
    return { stdout: stdout.trim(), ms: performance.now() - started };
  };
  try {
    await body({ home, put, run });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/** A `claude` that answers the two control requests, after `delay` seconds. */
const claudeStub = (account: object, usage: object | null, delay = 0) => `#!/bin/sh
printf '%s\\n' "$ANTHROPIC_API_KEY|$*" >> "$HOME/claude.calls"
sleep ${delay}
while read -r line; do
  case "$line" in
    *ccmeter-initialize*) printf '%s\\n' '${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "ccmeter-initialize", response: { account } } })}' ;;
    *ccmeter-usage*) printf '%s\\n' '${JSON.stringify({ type: "control_response", response: usage ? { subtype: "success", request_id: "ccmeter-usage", response: usage } : { subtype: "error", request_id: "ccmeter-usage", error: "Unknown subtype" } })}' ;;
  esac
done
`;

/** A `codex app-server` that answers initialize and account/rateLimits/read, after `delay` seconds. */
const codexStub = (result: object, delay = 0) => `#!/bin/sh
[ "$1" = app-server ] || exit 2
sleep ${delay}
while read -r line; do
  case "$line" in
    *'"id":1'*) printf '%s\\n' '{"id":1,"result":{}}' ;;
    *'"id":2'*) printf '%s\\n' '${JSON.stringify({ id: 2, result })}' ;;
  esac
done
`;

const codexLimits = (extra: object = {}, plan = "pro") => {
  const limits = { limitId: "codex", primary: { usedPercent: 98, windowDurationMins: 10080, resetsAt: Math.floor(Date.parse(reset) / 1000) }, secondary: null, planType: plan };
  return { rateLimits: limits, rateLimitsByLimitId: { codex: limits }, ...extra };
};

const signedIn = { tokenSource: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" };
const usageReply = (payload: object) => ({ subscription_type: "max", rate_limits_available: true, rate_limits: payload });

/** The direct Claude read's server: the usage payload (or `status`), after `delayMs`; counts its calls. */
function usageServer(payload: object, delayMs = 0, status = 200) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async () => {
      server.calls++;
      await Bun.sleep(delayMs);
      return status === 200 ? Response.json(payload) : new Response("no", { status });
    },
  }) as ReturnType<typeof Bun.serve> & { calls: number };
  server.calls = 0;
  return server;
}

const login = JSON.stringify({ claudeAiOauth: { accessToken: "fixture", subscriptionType: "max" } });

test("Claude is read through Claude Code's get_usage, in either payload shape", () =>
  withHome(async ({ put, run }) => {
    for (const payload of [LIMITS_PAYLOAD, MODEL_SCOPED_PAYLOAD]) {
      await put("claude", claudeStub(signedIn, usageReply(payload)), 0o755);
      const json = JSON.parse((await run(["--claude", "--json"])).stdout);
      keys(json, "claude generated_at");
      keys(json.claude, payload === LIMITS_PAYLOAD ? "ok plan via weekly scoped" : "ok plan via five_hour weekly scoped");
      expect(json.claude.via).toBe("cli");
      expect(json.claude.plan).toBe("max");
      expect(json.claude.weekly).toEqual({ pct: 30, resets_at: reset, week_gone_pct: 99 });
      expect(json.claude.scoped).toEqual([{ label: "Fable", group: "weekly", window: { pct: 20, resets_at: reset } }]);
    }
  }), 30_000);

test("how much of the week is gone: in --json and captured output, never in a terminal", () =>
  withHome(async ({ put, run, home }) => {
    await put("claude", claudeStub(signedIn, usageReply(MODEL_SCOPED_PAYLOAD)), 0o755);
    await put("codex", codexStub(codexLimits()), 0o755);
    const args = ["--claude", "--codex"];
    const json = JSON.parse((await run([...args, "--json"])).stdout);
    expect(json.codex.weekly.week_gone_pct).toBe(99);
    keys(json.claude.five_hour, "pct resets_at");
    keys(json.claude.scoped[0].window, "pct resets_at");

    const gone = (text: string) => text.split("\n").filter((l) => l.includes("% of week gone")).map((l) => l.trim().split(" ")[0]);
    expect(gone((await run([...args, "--no-color"])).stdout)).toEqual(["weekly", "weekly"]); // not 5h, not Fable

    let shown = "";
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/ccmeter.ts"), ...args, "--no-color"], {
      env: { HOME: home, PATH: `${home}:/bin`, XDG_STATE_HOME: home, CCMETER_NO_HISTORY: "1", CCMETER_CODEX_DAEMON: "0" },
      terminal: { cols: 120, rows: 40, data: (_t: unknown, d: Uint8Array) => void (shown += new TextDecoder().decode(d)) },
    } as Parameters<typeof Bun.spawn>[1]);
    await child.exited;
    // The terminal can deliver its last output just after the exit.
    for (let i = 0; i < 100 && !/Codex[^]*resets in/.test(shown); i++) await Bun.sleep(20);
    expect(shown).toMatch(/Codex[^]*resets in/);
    expect(gone(shown)).toEqual([]);
  }), 30_000);

test("Claude: the CLI's \"signed out\" stands; a CLI that can't answer leaves the direct read", () =>
  withHome(async ({ put, run, home }) => {
    await put(".claude/.credentials.json", login);
    await put("codex", codexStub(codexLimits(), 1), 0o755);
    const signedOutCli = claudeStub({ tokenSource: "none", apiProvider: "firstParty" }, { rate_limits_available: false });
    // Claude alone: the direct read goes first, and fails here, so the CLI is asked and its answer stands.
    const broken = usageServer({}, 0, 500);
    try {
      await put("claude", signedOutCli, 0o755);
      const env = { CCMETER_CLAUDE_USAGE_URL: broken.url.href };
      expect(JSON.parse((await run(["--claude", "--json"], env)).stdout).claude).toEqual({ ok: false, error: "not logged in — run: claude login", via: "cli" });
      expect((await run(["--claude", "--check"], env)).stdout).toBe("unreadable: claude");
    } finally {
      broken.stop(true);
    }
    // With Codex read too, the CLI answers first: "signed out" stands over the direct read's numbers.
    const working = usageServer(LIMITS_PAYLOAD);
    try {
      const env = { CCMETER_CLAUDE_USAGE_URL: working.url.href };
      expect(JSON.parse((await run(["--claude", "--codex", "--json"], env)).stdout).claude.error).toBe("not logged in — run: claude login");
      // No windows and not signed out (an API key, Bedrock): not the CLI's to answer, so the direct read stands.
      for (const account of [{ tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY" }, { tokenSource: "none", apiProvider: "bedrock" }]) {
        await put("claude", claudeStub(account, { rate_limits_available: false }), 0o755);
        expect(JSON.parse((await run(["--claude", "--codex", "--json"], env)).stdout).claude.via).toBe("api");
      }
      // A claude too old for get_usage answers it with an error, and none at all can't answer: the direct read again.
      await put("claude", claudeStub(signedIn, null), 0o755);
      expect(JSON.parse((await run(["--claude", "--codex", "--json"], env)).stdout).claude.via).toBe("api");
      await rm(join(home, "claude"));
      expect(JSON.parse((await run(["--claude", "--codex", "--json"], env)).stdout).claude.via).toBe("api");
    } finally {
      working.stop(true);
    }
  }), 30_000);

test("Claude: the CLI is taken when it is in before the run would end, and never makes a run slower", () =>
  withHome(async ({ put, run, home }) => {
    await put(".claude/.credentials.json", login);
    const calls = async () => (await readFile(join(home, "claude.calls"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).length;
    // Claude alone, direct read working: the CLI (slower than it) isn't started at all.
    await put("claude", claudeStub(signedIn, usageReply(LIMITS_PAYLOAD)), 0o755);
    const server = usageServer(LIMITS_PAYLOAD);
    try {
      const env = { CCMETER_CLAUDE_USAGE_URL: server.url.href };
      expect(JSON.parse((await run(["--claude", "--json"], env)).stdout).claude.via).toBe("api");
      expect([server.calls, await calls()]).toEqual([1, 0]);
      // Codex takes 1 s: the CLI answers inside that, and its answer is the one shown.
      await put("codex", codexStub(codexLimits(), 1), 0o755);
      expect(JSON.parse((await run(["--claude", "--codex", "--json"], env)).stdout).claude.via).toBe("cli");
      expect(await calls()).toBe(1);
    } finally {
      server.stop(true);
    }
    // A CLI slower than the rest of the run: the run ends when Codex and the direct read are both
    // done (~0.8 s here), as it did before the CLI was asked, not when the direct read would end
    // had it waited for Codex first (~1.6 s), nor when the CLI answers (3 s).
    await put("claude", claudeStub(signedIn, usageReply(LIMITS_PAYLOAD), 3), 0o755);
    await put("codex", codexStub(codexLimits(), 0.8), 0o755);
    const slowDirect = usageServer(LIMITS_PAYLOAD, 800);
    try {
      const { stdout, ms } = await run(["--claude", "--codex", "--json"], { CCMETER_CLAUDE_USAGE_URL: slowDirect.url.href });
      expect(JSON.parse(stdout).claude.via).toBe("api");
      expect(ms).toBeLessThan(1500); // ~0.85 s expected; 1.67 s with the direct read held back (90f3a14)
    } finally {
      slowDirect.stop(true);
    }
    // The direct read refused (a 429, a locked Keychain): the run waits for the CLI.
    const refused = usageServer({}, 0, 429);
    try {
      await put("claude", claudeStub(signedIn, usageReply(LIMITS_PAYLOAD), 1), 0o755);
      expect(JSON.parse((await run(["--claude", "--json"], { CCMETER_CLAUDE_USAGE_URL: refused.url.href })).stdout).claude.via).toBe("cli");
    } finally {
      refused.stop(true);
    }
  }), 30_000);

test("Claude --direct asks the CLI without the ANTHROPIC_* route", () =>
  withHome(async ({ put, run, home }) => {
    await put("claude", claudeStub(signedIn, usageReply(LIMITS_PAYLOAD)), 0o755);
    const json = JSON.parse((await run(["--claude", "--direct", "--json"], { ANTHROPIC_API_KEY: "sk-fixture" })).stdout);
    expect(json.claude.via).toBe("cli");
    const [call] = (await readFile(join(home, "claude.calls"), "utf8")).trim().split("\n");
    expect(call!.startsWith("|-p --input-format stream-json")).toBe(true);
  }), 30_000);


test("Codex shows its free resets and the plan names Codex itself uses", () =>
  withHome(async ({ put, run }) => {
    const grantedAt = Math.floor(Date.now() / 1000) - 86400;
    const expiresAt = grantedAt + 30 * 86400 - 1800; // mid-hour: "28d 23h" whatever the clock's seconds
    await put("codex", codexStub(codexLimits({
      rateLimitResetCredits: { availableCount: 1, credits: [
        { id: "RateLimitResetCredit_x", resetType: "codexRateLimits", status: "available", grantedAt, expiresAt, title: "Full reset", description: "…" },
      ] },
    }, "self_serve_business_prolite")), 0o755);
    const json = JSON.parse((await run(["--codex", "--json"])).stdout);
    keys(json.codex, "ok live plan captured_at_ms weekly reset_credits");
    keys(json.codex.reset_credits, "available_count credits");
    expect(json.codex.reset_credits.available_count).toBe(1);
    expect(json.codex.reset_credits.credits).toEqual([{
      title: "Full reset", status: "available", reset_type: "codex_rate_limits",
      granted_at: new Date(grantedAt * 1000).toISOString(), expires_at: new Date(expiresAt * 1000).toISOString(),
    }]);
    const text = (await run(["--codex", "--no-color"])).stdout;
    expect(text).toContain("Codex Business Premium");
    expect(text).toMatch(/reset {8}1  available {3}expires in 28d 23h · /);

    // No credits: no row, no key.
    await put("codex", codexStub(codexLimits({ rateLimitResetCredits: { availableCount: 0, credits: [] } }, "self_serve_business_newthing")), 0o755);
    const none = (await run(["--codex", "--no-color"])).stdout;
    expect(none).toContain("Codex Business Newthing");
    expect(none).not.toContain("reset ");
    keys(JSON.parse((await run(["--codex", "--json"])).stdout).codex, "ok live plan captured_at_ms weekly");
  }), 30_000);

test("Gemini: a recent agy reading comes first; without one the direct read fills in and agy is asked behind it", () =>
  withHome(async ({ put, run, home }) => {
    const groups = [{ name: "Gemini Models", weekly: { pct: 12, resetsAt: null } }];
    const usage = JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Gemini Models",
      buckets: [{ window: "weekly", remaining_fraction: 0.5, reset_time: reset }] }] } } });
    await put("agy", `#!/bin/sh\necho x >> "$HOME/agy.calls"\nprintf '%s' '${usage}'\n`, 0o755);
    await put(".gemini/antigravity-cli/antigravity-oauth-token", JSON.stringify({ token: { access_token: "fixture" } }));
    let directCalls = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (directCalls++, Response.json({ groups: [
      { name: "Gemini Models", buckets: [{ window: "weekly", remainingFraction: 0.8, resetTime: reset }] }] })) });
    const env = { CCMETER_GEMINI_QUOTA_URL: server.url.href };
    try {
      // An agy reading two minutes old: shown as is, no direct read, agy asked again behind the run.
      await put("ccmeter/gemini.json", JSON.stringify({ ok: true, via: "agy", capturedAt: Date.now() - 120_000, groups }));
      let json = JSON.parse((await run(["--gemini", "--json"], env)).stdout);
      expect([json.gemini.via, json.gemini.live, json.gemini.groups[0].weekly.pct, directCalls]).toEqual(["agy", false, 12, 0]);
      await Bun.sleep(1500);
      expect((await readFile(join(home, "agy.calls"), "utf8")).trim()).toBe("x");

      // Only a direct reading in the cache: the direct read answers now, and agy refreshes behind it.
      await rm(join(home, "agy.calls"));
      await rm(join(home, "ccmeter"), { recursive: true });
      await put("ccmeter/gemini.json", JSON.stringify({ ok: true, via: "api", capturedAt: Date.now() - 120_000, groups }));
      json = JSON.parse((await run(["--gemini", "--json"], env)).stdout);
      expect([json.gemini.via, json.gemini.live, Math.round(json.gemini.groups[0].weekly.pct), directCalls]).toEqual(["api", true, 20, 1]);
      await Bun.sleep(1500);
      expect((await readFile(join(home, "agy.calls"), "utf8")).trim()).toBe("x");
      const cached = JSON.parse(await readFile(join(home, "ccmeter/gemini.json"), "utf8"));
      expect([cached.via, cached.groups[0].weekly.pct]).toEqual(["agy", 50]);

      // The next run finds agy's reading and shows it.
      json = JSON.parse((await run(["--gemini", "--json"], env)).stdout);
      expect([json.gemini.via, directCalls]).toEqual(["agy", 1]);
    } finally {
      server.stop(true);
    }
  }), 30_000);

test("Gemini: an agy that can't answer is left alone for a while, not asked on every other run", () =>
  withHome(async ({ put, run, home }) => {
    await put("agy", `#!/bin/sh\necho x >> "$HOME/agy.calls"\necho "Error: Please sign in to view account usage." >&2\nexit 1\n`, 0o755);
    await put(".gemini/antigravity-cli/antigravity-oauth-token", JSON.stringify({ token: { access_token: "fixture" } }));
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ groups: [
      { name: "Gemini Models", buckets: [{ window: "weekly", remainingFraction: 0.8, resetTime: reset }] }] }) });
    try {
      for (let i = 0; i < 4; i++) {
        expect(JSON.parse((await run(["--gemini", "--json"], { CCMETER_GEMINI_QUOTA_URL: server.url.href })).stdout).gemini.via).toBe("api");
        await Bun.sleep(700); // each run's background agy finishes before the next run
      }
      expect((await readFile(join(home, "agy.calls"), "utf8")).trim().split("\n")).toEqual(["x"]);
    } finally {
      server.stop(true);
    }
  }), 30_000);

test("Gemini: an agy that fails behind a recent agy reading isn't restarted on every run", () =>
  withHome(async ({ put, run, home }) => {
    await put("agy", `#!/bin/sh\necho x >> "$HOME/agy.calls"\necho "Error: Please sign in to view account usage." >&2\nexit 1\n`, 0o755);
    // A good agy reading 90 s old: shown, and refreshed behind the run, which fails.
    await put("ccmeter/gemini.json", JSON.stringify({ ok: true, via: "agy", capturedAt: Date.now() - 90_000,
      groups: [{ name: "Gemini Models", weekly: { pct: 12, resetsAt: null } }] }));
    for (let i = 0; i < 4; i++) {
      expect(JSON.parse((await run(["--gemini", "--json"])).stdout).gemini.via).toBe("agy");
      await Bun.sleep(700);
    }
    expect((await readFile(join(home, "agy.calls"), "utf8")).trim().split("\n")).toEqual(["x"]);
  }), 30_000);
