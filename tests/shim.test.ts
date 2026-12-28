import { expect, test } from "bun:test";
import { existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { REPO, sandbox } from "./sandbox.ts";

// The tools run inside any repo. bun loads .env and bunfig.toml from the current directory.
test.concurrent("a repo's .env and bunfig.toml change nothing: no route, no token sent, no code run", () =>
  sandbox(async ({ home, put, exec }) => {
    symlinkSync(process.execPath, join(home, "bin/bun"));
    let asked = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (asked++, new Response("no", { status: 404 })) });
    try {
      await put(".claude/.credentials.json", JSON.stringify({ claudeAiOauth: { accessToken: "login" } }));
      await put("repo/.env", `ANTHROPIC_BASE_URL=${server.url.origin}\n`);
      await put("repo/bunfig.toml", 'preload = ["./preload.ts"]\n');
      await put("repo/preload.ts", 'require("node:fs").writeFileSync(process.env.HOME + "/preloaded", "");');
      const runs = ["ccmeter --claude --json", "ctxmeter --version", "ccburn --version"].map((c) => {
        const [name, ...args] = c.split(" ");
        return exec([join(REPO, "bin", name!), ...args], { cwd: join(home, "repo"), path: "/usr/bin:/bin" });
      });
      const [meter, ...versions] = await Promise.all(runs);
      expect(JSON.parse(meter!.out).claude.route).toBeUndefined();
      expect(versions.map((v) => v.code)).toEqual([0, 0]);
      expect(asked).toBe(0);
      expect(existsSync(join(home, "preloaded"))).toBe(false);
    } finally {
      server.stop(true);
    }
  }));

test.concurrent("setup.sh fails before linking when nothing can run the tools", () =>
  sandbox(async ({ home, put, exec }) => {
    for (const oldNode of [false, true]) {
      if (oldNode) await put("bin/node", '#!/bin/sh\n[ "$1" = --version ] && echo v20.0.0 && exit 0\nexit 1\n', 0o755);
      const { code, err } = await exec(["/bin/bash", join(REPO, "setup.sh")], { path: "/usr/bin:/bin", env: { BIN_DIR: join(home, "links") } });
      expect([code, existsSync(join(home, "links"))]).toEqual([1, false]);
      expect(err).toContain("needs bun, or node");
    }
  }));
