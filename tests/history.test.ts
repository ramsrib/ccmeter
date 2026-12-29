import { expect, mock, test } from "bun:test";
import { existsSync, lstatSync } from "node:fs";
import * as fs from "node:fs/promises";
import { mkdir, readFile, symlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { DAY, iso, sandbox, type Sandbox } from "./sandbox.ts";

const now = Date.now();

/** 9 MB of readings, over the size that has them trimmed: 9000 recent ones after 500 old ones. */
const rows = Array.from({ length: 9500 }, (_, i) => JSON.stringify({ at_ms: now - (i < 500 ? 40 : 5) * DAY + i, claude: { pad: "x".repeat(930) } })).join("\n") + "\n";
const read = async (path: string) => (await readFile(path, "utf8")).trim().split("\n").map((l) => JSON.parse(l));

/** Run `n` checks at once, each reading another percentage. */
async function checks({ put, tool }: Sandbox, n: number, env = {}): Promise<number[]> {
  await put(".claude/.credentials.json", JSON.stringify({ claudeAiOauth: { accessToken: "t" } }));
  let pct = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ seven_day: { utilization: ++pct, resets_at: iso(now + DAY) } }) });
  try {
    const all = await Promise.all(Array.from({ length: n }, () => tool("ccmeter", ["--claude", "--check"], { CCMETER_CLAUDE_USAGE_URL: server.url.href, ...env })));
    return all.map((r) => r.code);
  } finally {
    server.stop(true);
  }
}

test.concurrent("checks that run while the history is trimmed all keep their row", () =>
  sandbox(async (s) => {
    const path = join(s.home, "state/ccmeter/history.jsonl");
    for (let round = 0; round < 3; round++) {
      await s.put("state/ccmeter/history.jsonl", rows);
      expect(await checks(s, 12)).toEqual(Array(12).fill(0));
      const kept = await read(path);
      const added = new Set(kept.flatMap((r) => r.claude.weekly?.pct ?? []));
      expect(added.size).toBe(12);
      expect(kept.filter((r) => r.claude.pad).length).toBe(9000);
      expect(existsSync(`${path}.trim`)).toBe(false);
    }
  }), 20_000);

test.concurrent("a trim that died is cleared, and a symlinked history stays one", () =>
  sandbox(async (s) => {
    await s.put("synced/history.jsonl", rows);
    await s.put("synced/history.jsonl.trim", "half a fi");
    await mkdir(join(s.home, "state"), { recursive: true });
    const link = join(s.home, "state/history.jsonl");
    await symlink(join(s.home, "synced/history.jsonl"), link);
    await utimes(join(s.home, "synced/history.jsonl.trim"), new Date(now - DAY), new Date(now - DAY));
    for (let i = 0; i < 2; i++) await checks(s, 1, { CCMETER_HISTORY: link });
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect((await read(link)).length).toBe(9002);
  }));

test("a row written just as a trim replaces the file is added to the new one", () =>
  sandbox(async ({ home }) => {
    const path = join(home, "history.jsonl");
    const real = { ...fs };
    let swapped = false;
    mock.module("node:fs/promises", () => ({
      ...real,
      open: async (...args: Parameters<typeof fs.open>) => {
        const file = await real.open(...args);
        if (args[0] === path && !swapped) {
          swapped = true;
          await real.writeFile(`${path}.new`, "");
          await real.rename(`${path}.new`, path);
        }
        return file;
      },
    }));
    process.env.CCMETER_HISTORY = path;
    try {
      const { appendHistory } = await import("../src/lib/history.ts");
      await appendHistory({ at: now, codex: {} });
      expect([swapped, (await read(path)).length]).toEqual([true, 1]);
    } finally {
      delete process.env.CCMETER_HISTORY;
      mock.module("node:fs/promises", () => real);
    }
  }));
