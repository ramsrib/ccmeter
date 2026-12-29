import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { DAY, HOUR, iso, lines, sandbox } from "./sandbox.ts";

const now = Date.now();
const usage = (pct: number) => ({ five_hour: null, seven_day: { utilization: pct, resets_at: iso(now + DAY) } });
const login = (accessToken: string, expiresAt = now + HOUR) => JSON.stringify({ claudeAiOauth: { accessToken, expiresAt } });

/** A loopback server that keeps what each request carried. */
function serve(reply: (r: Request) => Response) {
  const seen: Request[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => (seen.push(r), reply(r)) });
  return { seen, url: server.url.origin, [Symbol.dispose]: () => void server.stop(true) };
}

const snapshot = (five: number, fiveReset: number, week: number, weekReset: number) =>
  lines({ timestamp: iso(now - 2 * HOUR), payload: { type: "token_count", rate_limits: {
    primary: { window_minutes: 300, used_percent: five, resets_at: Math.floor(fiveReset / 1000) },
    secondary: { window_minutes: 10080, used_percent: week, resets_at: Math.floor(weekReset / 1000) },
  } } });

test.concurrent("--check: a Codex snapshot whose window has reset since is unreadable, not tight or fine", () =>
  sandbox(async ({ put, tool }) => {
    const check = async () => {
      const { code, out } = await tool("ccmeter", ["--codex", "--check"]);
      return [code, out];
    };
    await put(".codex/sessions/r.jsonl", snapshot(97, now - HOUR, 20, now + DAY));
    expect(await check()).toEqual([3, "unreadable: codex"]);
    expect((await tool("ccmeter", ["--codex"])).out).toMatch(/5h +97% .*has reset since this snapshot\n +weekly +20% .*resets in/);
    await put(".codex/sessions/r.jsonl", snapshot(10, now - HOUR, 96, now + DAY));
    expect(await check()).toEqual([3, "unreadable: codex; tight: codex weekly 96%"]);
    await put(".codex/sessions/r.jsonl", snapshot(97, now + HOUR, 20, now + DAY));
    expect(await check()).toEqual([2, "tight (>= 85%): codex 5h 97%"]);
  }));

test.concurrent("--check: a Claude reply with no windows is unreadable", () =>
  sandbox(async ({ put, tool }) => {
    await put(".claude/.credentials.json", login("t"));
    using server = serve(() => Response.json({ five_hour: null, seven_day: null, limits: [] }));
    const { code, out } = await tool("ccmeter", ["--claude", "--check"], { CCMETER_CLAUDE_USAGE_URL: server.url });
    expect([code, out]).toEqual([3, "unreadable: claude"]);
  }));

test.concurrent("--check: a window exactly at --at is tight, however its fraction rounds", () =>
  sandbox(async ({ put, tool }) => {
    await put(".gemini/antigravity-cli/antigravity-oauth-token", JSON.stringify({ token: { access_token: "t" } }));
    using server = serve(() => Response.json({ groups: [{ name: "Gemini Models", buckets: [{ window: "weekly", remainingFraction: 0.55 }] }] }));
    const { code, out } = await tool("ccmeter", ["--gemini", "--check", "--at", "45"], { CCMETER_GEMINI_QUOTA_URL: server.url });
    expect([code, out]).toEqual([2, "tight (>= 45%): gemini weekly 45%"]);
  }));

test.concurrent("a gateway's redirect to another host doesn't get the API key; one to itself is followed", () =>
  sandbox(async ({ tool }) => {
    const limits = { headers: { "anthropic-ratelimit-unified-7d-utilization": "0.2" } };
    using other = serve(() => new Response(null, limits));
    using gateway = serve((r) => {
      const path = new URL(r.url).pathname;
      const next: Record<string, string> = { "/moved/v1/messages": "/twice/v1/messages", "/twice/v1/messages": "/v1/messages", "/round/v1/messages": "/round/v1/messages" };
      // A 302 is followed as a GET, as fetch does it.
      if (path === "/found/v1/messages") return new Response(null, { status: 302, headers: { location: "/quota" } });
      if (path === "/quota") return r.method === "GET" ? new Response(null, limits) : new Response(null, { status: 405 });
      if (path === "/login/v1/messages") return new Response(null, { status: 302, headers: { location: other.url } });
      if (next[path]) return new Response(null, { status: 308, headers: { location: next[path] } });
      return path === "/v1/messages" ? new Response(null, limits) : new Response(null, { status: 307, headers: { location: `${other.url}/v1/messages` } });
    });
    const check = (base: string) => tool("ccmeter", ["--claude", "--json"], { ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: "key" });
    const [away, same, round, found, signIn] = await Promise.all(["away", "moved", "round", "found", "login"].map((p) => check(`${gateway.url}/${p}`)));
    expect(other.seen).toEqual([]);
    expect(JSON.parse(round!.out).claude.error).toContain("HTTP 308"); // a loop ends
    expect(JSON.parse(away!.out).claude.error).toContain("HTTP 307");
    expect(JSON.parse(signIn!.out).claude.error).toContain("HTTP 302");
    expect(JSON.parse(found!.out).claude.weekly.pct).toBe(20);
    expect(JSON.parse(same!.out).claude.weekly.pct).toBe(20);
  }));

test.concurrent("CODEX_HOME: the snapshot is that profile's", () =>
  sandbox(async ({ home, put, tool }) => {
    await put(".codex/sessions/r.jsonl", snapshot(1, now + HOUR, 12, now + DAY));
    await put("other/sessions/r.jsonl", snapshot(1, now + HOUR, 96, now + DAY));
    expect((await tool("ccmeter", ["--codex", "--check"], { CODEX_HOME: join(home, "other") })).out).toBe("tight (>= 85%): codex weekly 96%");
  }));

test.concurrent("CLAUDE_CONFIG_DIR: each profile's own login is read, from its file or its Keychain entry", () =>
  sandbox(async ({ home, put, tool }) => {
    const other = join(home, "other");
    using server = serve((r) => Response.json(usage(r.headers.get("authorization") === "Bearer default" ? 20 : 95)));
    const pct = async (env: Record<string, string> = {}) =>
      JSON.parse((await tool("ccmeter", ["--claude", "--json"], { CCMETER_CLAUDE_USAGE_URL: server.url, ...env })).out).claude.weekly.pct;
    await put(".claude/.credentials.json", login("default"));
    await put("other/.credentials.json", login("other"));
    expect(await Promise.all([pct(), pct({ CLAUDE_CONFIG_DIR: other })])).toEqual([20, 95]);
    if (process.platform !== "darwin") return;

    // The other profile's login expires later, which once made it the default's reading.
    const service = `Claude Code-credentials-${createHash("sha256").update(other).digest("hex").slice(0, 8)}`;
    const item = (name: string) => `keychain: "k"\n    "acct"<blob>="u"\n    "svce"<blob>="${name}"\n`;
    await put("dump", item("Claude Code-credentials") + item(service));
    await put("bin/security", `#!/bin/sh
case "$*" in
  dump-keychain) cat "$HOME/dump" ;;
  *"${service} "*) echo '${login("other", now + 8 * HOUR)}' ;;
  *"Claude Code-credentials "*) echo '${login("default")}' ;;
  *) exit 44 ;;
esac
`, 0o755);
    await put(".claude/.credentials.json", "{}");
    await put("other/.credentials.json", "{}");
    expect(await Promise.all([pct(), pct({ CLAUDE_CONFIG_DIR: other })])).toEqual([20, 95]);
  }));

test.concurrent("a relative CLAUDE_CONFIG_DIR: Claude Code's CLI gets it as written, and its \"signed out\" is no answer", () =>
  sandbox(async ({ home, put, tool }) => {
    const reply = (id: string, response: object) => `echo '${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: id, response } })}'`;
    // Signed in for "profile" while $HOME/keychain exists, as with a Keychain login; signed out otherwise.
    await put("bin/claude", `#!/bin/sh
read -r line
if [ "$CLAUDE_CONFIG_DIR" = profile ] && [ -f "$HOME/keychain" ]; then
  ${reply("ccmeter-usage", { subscription_type: "max", rate_limits_available: true, rate_limits: usage(30) })}
else
  ${reply("ccmeter-initialize", { account: { tokenSource: "none" } })}
fi
`, 0o755);
    await put("bin/codex", "#!/bin/sh\nsleep 0.5\n", 0o755); // time for the CLI to answer first
    await put("a/profile/.credentials.json", login("t"));
    using throttled = serve(() => new Response(null, { status: 429 }));
    using working = serve(() => Response.json(usage(20)));
    const read = async (url: string) =>
      JSON.parse((await tool("ccmeter", ["--claude", "--codex", "--json"], { CLAUDE_CONFIG_DIR: "profile", CCMETER_CLAUDE_USAGE_URL: url }, join(home, "a"))).out).claude;
    expect(await read(working.url)).toMatchObject({ ok: true, via: "api", weekly: { pct: 20 } });
    expect(await read(throttled.url)).toMatchObject({ ok: false, error: "HTTP 429" });
    await put("keychain", "");
    expect(await read(throttled.url)).toMatchObject({ ok: true, via: "cli", weekly: { pct: 30 } });
  }));

test.concurrent("a Keychain read nobody approves is given up in the background, and the file stands in", () =>
  sandbox(async ({ put, tool }) => {
    await put("bin/security", "#!/bin/sh\nexec sleep 20\n", 0o755);
    await put(".claude/.credentials.json", login("t"));
    using server = serve(() => Response.json(usage(20)));
    const { out } = await tool("ccmeter", ["--claude", "--check"], { CCMETER_CLAUDE_USAGE_URL: server.url, CCMETER_KEYCHAIN_TIMEOUT_MS: "200" });
    expect(out).toBe("ok (all under 85%)");
  }));

test.concurrent("a relative CODEX_HOME reaches Codex as the same profile", () =>
  sandbox(async ({ home, put, tool }) => {
    await put("bin/codex", `#!/bin/sh
used=$(cat "$CODEX_HOME/used") || exit 1
while read -r line; do
  case "$line" in
    *'"id":1'*) echo '{"id":1,"result":{}}' ;;
    *'"id":2'*) echo '{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":'$used',"windowDurationMins":10080}}}}' ;;
  esac
done
`, 0o755);
    await put("work/profile/used", "96");
    await put("work/profile/sessions/r.jsonl", snapshot(1, now + HOUR, 12, now + DAY));
    expect((await tool("ccmeter", ["--codex", "--check"], { CODEX_HOME: "profile" }, join(home, "work"))).out).toBe("tight (>= 85%): codex weekly 96%");
  }));

test.concurrent("CODEX_HOME: the daemon asked is that profile's", () =>
  sandbox(async ({ home, tool }) => {
    const daemon = async (dir: string, usedPercent: number) => {
      await mkdir(join(home, dir, "app-server-control"), { recursive: true });
      return Bun.serve({
        unix: join(home, dir, "app-server-control/app-server-control.sock"),
        fetch: (r, server) => (server.upgrade(r) ? undefined : new Response("no", { status: 400 })),
        websocket: {
          message(ws, m) {
            const { id } = JSON.parse(String(m));
            if (id) ws.send(JSON.stringify({ id, result: id === 1 ? {} : { rateLimits: { primary: { usedPercent, windowDurationMins: 10080 } } } }));
          },
        },
      });
    };
    const servers = [await daemon(".codex", 12), await daemon("other", 96)];
    try {
      const check = async (env = {}) => (await tool("ccmeter", ["--codex", "--check"], { CCMETER_CODEX_DAEMON: "1", ...env })).out;
      expect(await check()).toBe("ok (all under 85%)");
      expect(await check({ CODEX_HOME: join(home, "other") })).toBe("tight (>= 85%): codex weekly 96%");
    } finally {
      for (const s of servers) s.stop(true);
    }
  }));

test.concurrent("an archived session can hold the newest Codex snapshot", () =>
  sandbox(async ({ put, tool }) => {
    await put(".codex/archived_sessions/new.jsonl", snapshot(1, now + HOUR, 96, now + DAY));
    await put(".codex/sessions/old.jsonl", snapshot(1, now + HOUR, 12, now + DAY).replace(iso(now - 2 * HOUR), iso(now - 3 * HOUR)));
    expect((await tool("ccmeter", ["--codex", "--check"])).out).toBe("tight (>= 85%): codex weekly 96%");
  }));

test.concurrent("credits without a window are no quota reading: the CLI is asked, and --check doesn't pass", () =>
  sandbox(async ({ put, tool }) => {
    await put(".claude/.credentials.json", login("t"));
    using server = serve(() => Response.json({ five_hour: null, seven_day: null, extra_usage: { is_enabled: true, utilization: 3 } }));
    const run = (flag: string) => tool("ccmeter", ["--claude", flag], { CCMETER_CLAUDE_USAGE_URL: server.url });
    expect((await run("--check")).out).toBe("unreadable: claude");
    expect((await run("--no-color")).out).toMatch(/credits +3%/); // still shown
    const answer = { type: "control_response", response: { subtype: "success", request_id: "ccmeter-usage", response: { rate_limits_available: true, rate_limits: usage(96) } } };
    await put("bin/claude", `#!/bin/sh\nread -r line\necho '${JSON.stringify(answer)}'\n`, 0o755);
    expect((await run("--check")).out).toBe("tight (>= 85%): claude weekly 96%");
  }));

test.concurrent("a cached Gemini reading whose window has reset is read again, or is unreadable", () =>
  sandbox(async ({ put, tool }) => {
    const cached = JSON.stringify({ ok: true, via: "agy", capturedAt: now - 30_000, groups: [{ name: "Gemini Models", fiveHour: { pct: 98, resetsAt: now - 10_000 } }] });
    await put(".gemini/antigravity-cli/antigravity-oauth-token", JSON.stringify({ token: { access_token: "t" } }));
    await put("bin/agy", "#!/bin/sh\necho 'Error: Please sign in' >&2\nexit 1\n", 0o755);
    using server = serve(() => Response.json({ groups: [{ name: "Gemini Models", buckets: [{ window: "5h", remainingFraction: 0.99 }] }] }));
    using down = serve(() => new Response(null, { status: 500 }));
    for (const [url, out] of [[server.url, "ok (all under 85%)"], [down.url, "unreadable: gemini"]] as const) {
      await put("state/ccmeter/gemini.json", cached);
      expect((await tool("ccmeter", ["--gemini", "--check"], { CCMETER_GEMINI_QUOTA_URL: url })).out).toBe(out);
    }
  }));
