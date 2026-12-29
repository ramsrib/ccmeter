import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { lines, sandbox } from "./sandbox.ts";

const reply = (model: string, tokens: number) => ({ type: "assistant", message: { id: "m", model, usage: { input_tokens: tokens } } });

test.concurrent("--threshold: applied to --all, and refused when it isn't a number", () =>
  sandbox(async ({ put, tool }) => {
    await put(".claude/projects/p/full.jsonl", lines(reply("claude-opus-4-6", 190_000)));
    await put(".claude/projects/p/idle.jsonl", lines(reply("claude-opus-4-6", 10_000)));
    const code = async (...args: string[]) => (await tool("ctxmeter", args)).code;
    expect(await Promise.all([
      code("--all", "--threshold", "80"),
      code("--all", "--threshold", "80", "--json"),
      code("--all", "--threshold", "99"),
      code("--session", "full", "--threshold", "80"),
      code("--session", "full", "--threshold", "80%"),
      code("--session", "full", "--threshold", ""),
    ])).toEqual([1, 1, 0, 1, 2, 2]);
  }));

test.concurrent("the window is the recorded model's; [1m] counts for the model it configures, nearest settings first", () =>
  sandbox(async ({ home, put, tool }) => {
    const models = ["claude-opus-5-6", "claude-opus-4-8", "claude-fable-5-2", "claude-sonnet-5", "claude-haiku-5-5", "claude-opus-4-6", "claude-haiku-4-5-20251001", "claude-sonnet-4-20250514", "claude-3-5-sonnet-20241022", "claude-mythos-5-2", "claude-mythos-preview", "claude-sonnet-4-6"];
    for (const m of models) await put(`.claude/projects/p/${m}.jsonl`, lines(reply(m, 150_000)));
    const limits = async (env = {}, cwd = home) => {
      const all: { model: string; limit: number }[] = JSON.parse((await tool("ctxmeter", ["--all", "--json"], env, cwd)).out);
      return models.map((m) => all.find((c) => c.model === m)!.limit / 1000);
    };
    expect(await limits()).toEqual([1000, 1000, 1000, 1000, 1000, 200, 200, 200, 200, 1000, 1000, 200]);
    expect(await limits({ CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" })).toEqual(models.map(() => 200));
    await put(".claude/settings.json", '{"model":"opus[1m]","env":{"CLAUDE_CODE_DISABLE_1M_CONTEXT":"true"}}');
    expect(await limits()).toEqual(models.map(() => 200)); // a plain terminal has it from the file alone
    await put(".claude/settings.json", '{"model":"opus[1m]"}');
    expect(await limits()).toEqual([1000, 1000, 1000, 1000, 1000, 1000, 200, 200, 200, 1000, 1000, 200]);
    // What each configured name makes of Opus 4.6, Haiku 4.5 and Sonnet 4.6.
    for (const [name, want] of Object.entries({
      "opusplan[1m]": [1000, 200, 1000], "best[1m]": [1000, 200, 200], "default[1m]": [1000, 200, 1000], "sonnet[1m]": [200, 200, 1000],
      "my-gateway-opus[1m]": [200, 200, 200], "claude-3-5-sonnet-20241022[1m]": [200, 200, 200],
    })) {
      const got = await limits({ ANTHROPIC_MODEL: name });
      expect([name, got[5], got[6], got[11]]).toEqual([name, ...want]);
    }
    await put("repo/.claude/settings.local.json", '{"model":"claude-opus-4-6"}');
    expect(await limits({}, join(home, "repo"))).toEqual([1000, 1000, 1000, 1000, 1000, 200, 200, 200, 200, 1000, 1000, 200]);
  }));

test.concurrent("settings are the session's project's, wherever ctxmeter runs", () =>
  sandbox(async ({ home, put, tool }) => {
    // A session started in `start` that has moved to `at` since; 170k of 200k is 85%.
    const session = (id: string, start: string, at = start) =>
      put(`.claude/projects/${join(home, start).replace(/[^a-zA-Z0-9]/g, "-")}/${id}.jsonl`, lines({ ...reply("claude-opus-5-6", 170_000), cwd: join(home, at) }));
    const off = '{"env":{"CLAUDE_CODE_DISABLE_1M_CONTEXT":"1"}}';
    await put("shared/.claude/settings.json", off);
    await put("main/.claude/settings.local.json", off);
    await put("main/.git/HEAD", "");
    await put("main/sub/x", "");
    await put("tree/.git", `gitdir: ${join(home, "main/.git/worktrees/tree")}\n`);
    await put("near/tree/.git", "gitdir: ../../main/.git/worktrees/near\n"); // git worktree add --relative-paths
    await put("plain/x", "");
    await Promise.all([session("shared", "shared", "shared/deep/er"), session("sub", "main/sub"), session("tree", "tree"), session("near", "near/tree"), session("plain", "plain")]);
    const code = async (cwd: string, ...args: string[]) => (await tool("ctxmeter", [...args, "--threshold", "80"], {}, join(home, cwd))).code;
    for (const cwd of ["plain", "shared", "main/sub"])
      expect(await Promise.all(["shared", "sub", "tree", "near", "plain"].map((id) => code(cwd, "--session", id)))).toEqual([1, 1, 1, 1, 0]);
    expect(await code("plain", "--all")).toBe(1);
  }));

test.concurrent("after a compaction, usage is unknown until the next reply", () =>
  sandbox(async ({ put, tool }) => {
    const boundary = { type: "system", subtype: "compact_boundary", compactMetadata: { preTokens: 190_000, postTokens: 9_000 } };
    await put(".claude/projects/p/s.jsonl", lines(reply("claude-opus-4-6", 190_000), boundary));
    const waiting = await tool("ctxmeter", ["--session", "s"]);
    expect(waiting.code).toBe(2);
    expect(waiting.err).toContain("compacted since the last reply");
    // --all names it, and a guard over all sessions can't pass on the others alone.
    await put(".claude/projects/p/low.jsonl", lines(reply("claude-opus-4-6", 10_000)));
    await put(".claude/projects/p/new.jsonl", lines({ type: "user", message: { content: "hi" } }));
    const all = await tool("ctxmeter", ["--all", "--threshold", "80"]);
    expect([all.code, all.out.includes("10k / 200k"), all.err]).toEqual([2, true, `ctxmeter: s: ${waiting.err.replace("ctxmeter: ", "")}`]);
    expect((await tool("ctxmeter", ["--all", "--threshold", "5"])).code).toBe(1);
    expect((await tool("ctxmeter", ["--all"])).code).toBe(0);
    await put(".claude/projects/p/s.jsonl", lines(reply("claude-opus-4-6", 190_000), boundary, reply("claude-opus-4-6", 30_000)));
    expect((await tool("ctxmeter", ["--session", "s"])).out).toContain("30k / 200k");
    expect((await tool("ctxmeter", ["--all", "--threshold", "80"])).code).toBe(0); // "new" has no reply yet
  }));

test.concurrent("a session with no transcript is not answered for by another one", () =>
  sandbox(async ({ home, put, tool }) => {
    await put(`.claude/projects/${home.replace(/[^a-zA-Z0-9]/g, "-")}/other.jsonl`, lines(reply("claude-opus-5-6", 50_000)));
    expect((await tool("ctxmeter", ["--threshold", "80"])).out).toContain("guessed from cwd");
    const mine = await tool("ctxmeter", ["--threshold", "80"], { CLAUDE_CODE_SESSION_ID: "new" });
    expect([mine.code, mine.out]).toEqual([2, ""]);
  }));

test.concurrent("a checkout outside HOME finds its transcript, and CLAUDE_CONFIG_DIR moves where they are", () =>
  sandbox(async ({ home, put, tool }) => {
    await put("work/repo/sub/x", "");
    await put(`user/profile/projects/${join(home, "work/repo").replace(/[^a-zA-Z0-9]/g, "-")}/s.jsonl`, lines(reply("claude-opus-5-6", 350_000)));
    const env = { HOME: join(home, "user"), CLAUDE_CONFIG_DIR: join(home, "user/profile") };
    expect((await tool("ctxmeter", [], env, join(home, "work/repo/sub"))).out).toContain("350k / 1000k");
  }));

test.concurrent("after /cd, the settings are the new project's even before its first reply", () =>
  sandbox(async ({ home, put, tool }) => {
    const slug = (dir: string) => join(home, dir).replace(/[^a-zA-Z0-9]/g, "-");
    await put("new-home/.app/.claude/settings.json", '{"env":{"CLAUDE_CODE_DISABLE_1M_CONTEXT":"1"}}');
    await put("old/x", "");
    // Claude Code moves the transcript to the new project's folder; its last reply was in the old one.
    await put(`.claude/projects/${slug("new-home/.app")}/moved.jsonl`, lines({ ...reply("claude-opus-5-6", 170_000), cwd: join(home, "old") }));
    expect((await tool("ctxmeter", ["--session", "moved", "--threshold", "80"], {}, join(home, "old"))).code).toBe(1);
  }));

test.concurrent("a window named by the configuration: an exact [1m] model, and the context cap", () =>
  sandbox(async ({ put, tool }) => {
    for (const [id, model] of [["old", "claude-opus-4-6"], ["new", "claude-opus-5-6"], ["other", "gateway-model"]] as const)
      await put(`.claude/projects/p/${id}.jsonl`, lines(reply(model, 170_000)));
    const limits = async (env: Record<string, string> = {}) => {
      const all: { session: string; limit: number }[] = JSON.parse((await tool("ctxmeter", ["--all", "--json"], env)).out);
      return ["old", "new", "other"].map((id) => all.find((c) => c.session === id)!.limit / 1000);
    };
    const cap = { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "160_000" };
    expect(await limits(cap)).toEqual([200, 1000, 160]); // a known model keeps its own unless compaction is off
    expect(await limits({ ...cap, DISABLE_COMPACT: "1" })).toEqual([160, 160, 160]); // and using more than a cap doesn't lift it
    expect(await limits({ ANTHROPIC_MODEL: "claude-opus-4-6[1m]" })).toEqual([1000, 1000, 1000]);
    // An id Claude Code doesn't know has 1M; only its own [1m] overrules a cap, and only with 1M on.
    expect(await limits({ ...cap, ANTHROPIC_MODEL: "gateway-model[1m]" })).toEqual([200, 1000, 1000]);
    expect(await limits({ ...cap, ANTHROPIC_MODEL: "gateway-model[1m]", CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" })).toEqual([200, 200, 160]);
    expect(await limits({ CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" })).toEqual([200, 200, 200]);
    await put(".claude/settings.json", '{"model":"claude-opus-4-8[1m]"}');
    expect(await limits()).toEqual([200, 1000, 1000]);
    await put(".claude/settings.json", '{"model":"opus[1m]"}');
    expect(await limits(cap)).toEqual([1000, 1000, 160]);
  }));

test.concurrent("a gateway's id is sized as the Claude model the settings map it to", () =>
  sandbox(async ({ home, put, tool }) => {
    for (const id of ["gw-old", "gw-new", "gw-row", "gw-self"]) await put(`.claude/projects/p/${id}.jsonl`, lines({ ...reply(id, 170_000), cwd: home }));
    await put("repo/.claude/settings.json", '{"modelOverrides":{"claude-opus-4-6":"gw-old"}}');
    await put(".claude/settings.json", JSON.stringify({
      modelOverrides: { "claude-opus-4-6": "gw-elsewhere", "claude-opus-4-8": "gw-new", "gw-self": "gw-self" },
      modelPicker: { options: [{ model: "gw-row", behavesAs: "claude-sonnet-4-6" }] },
    }));
    await put(`.claude/projects/${join(home, "repo").replace(/[^a-zA-Z0-9]/g, "-")}/gw-old.jsonl`, lines({ ...reply("gw-old", 170_000), cwd: join(home, "repo") }));
    await rm(join(home, ".claude/projects/p/gw-old.jsonl"));
    const limits = async (env: Record<string, string> = {}) => {
      const all: { session: string; limit: number }[] = JSON.parse((await tool("ctxmeter", ["--all", "--json"], env)).out);
      return ["gw-old", "gw-new", "gw-row", "gw-self"].map((id) => all.find((c) => c.session === id)!.limit / 1000);
    };
    const cap = { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000000" };
    expect(await limits()).toEqual([200, 1000, 200, 1000]);
    expect(await limits(cap)).toEqual([200, 1000, 200, 1000]); // only an unknown model has the cap with compaction on
    expect((await tool("ctxmeter", ["--session", "gw-old", "--threshold", "80"], cap)).code).toBe(1);
    expect(await limits({ ANTHROPIC_MODEL: "claude-opus-4-6[1m]" })).toEqual([1000, 1000, 200, 1000]);
    expect(await limits({ ANTHROPIC_MODEL: "gw-row[1m]" })).toEqual([200, 1000, 1000, 1000]);
  }));

test.concurrent("another session's environment says nothing about the others", () =>
  sandbox(async ({ put, tool }) => {
    for (const id of ["mine", "theirs"]) await put(`.claude/projects/p/${id}.jsonl`, lines(reply("claude-opus-5-6", 170_000)));
    const env = { CLAUDE_CODE_SESSION_ID: "mine", CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" };
    const all: { session: string; limit: number }[] = JSON.parse((await tool("ctxmeter", ["--all", "--json"], env)).out);
    expect(Object.fromEntries(all.map((c) => [c.session, c.limit]))).toEqual({ mine: 200_000, theirs: 1_000_000 });
    expect((await tool("ctxmeter", ["--session", "theirs", "--threshold", "80"], env)).code).toBe(0);
  }));
