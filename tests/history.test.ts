import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, readFile, symlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { DAY, iso, REPO, sandbox, type Sandbox } from "./sandbox.ts";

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
      const added = kept.flatMap((r) => r.claude.weekly?.pct ?? []).sort((a, b) => a - b);
      expect(added).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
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

// A trimmer that waits just before it replaces the file until another run has added its row,
// or for a second if that run waits for it. Then it goes on, or is killed once the file is replaced.
const trimmer = `
  import { createRequire, syncBuiltinESMExports } from "node:module";
  import { existsSync, writeFileSync } from "node:fs";
  const fs = createRequire(import.meta.url)("node:fs/promises");
  const { rename } = fs;
  fs.rename = async (...args) => {
    writeFileSync("renaming", "");
    for (let i = 0; i < 50 && !existsSync("added"); i++) await new Promise((r) => setTimeout(r, 20));
    await rename(...args);
    if (process.env.KILLED) process.kill(process.pid, "SIGKILL");
  };
  syncBuiltinESMExports();
  const { appendHistory } = await import(${JSON.stringify(join(REPO, "src/lib/history.ts"))});
  await appendHistory({ at: ${now}, codex: { weekly: { pct: 2 } } });
`;

for (const KILLED of ["", "1"])
  test.concurrent(`a row added while a trim replaces the file is there once${KILLED && ", even if the trim is killed"}`, () =>
    sandbox(async (s) => {
      await s.put("state/ccmeter/history.jsonl", rows);
      await s.put("trimmer.mjs", trimmer);
      const trimming = s.exec([process.execPath, "trimmer.mjs"], { env: { KILLED } });
      while (!existsSync(join(s.home, "renaming"))) await Bun.sleep(5);
      expect(await checks(s, 1)).toEqual([0]);
      await s.put("added", "");
      expect((await trimming).code).toBe(KILLED ? 137 : 0);
      const kept = await read(join(s.home, "state/ccmeter/history.jsonl"));
      expect(kept.slice(9000).map((r) => (r.codex ?? r.claude).weekly?.pct)).toEqual([2, 1]);
      expect(kept.length).toBe(9002);
    }), 20_000);

test.concurrent("a run doesn't wait forever for one that is stopped", () =>
  sandbox(async (s) => {
    const path = join(s.home, "state/ccmeter/history.jsonl");
    await s.put("state/ccmeter/history.jsonl", "");
    const stopped = new Database(`${path}.lock`);
    stopped.exec("BEGIN EXCLUSIVE");
    try {
      expect(await checks(s, 1)).toEqual([0]);
    } finally {
      stopped.close();
    }
    expect((await read(path)).length).toBe(1);
  }), 20_000);
