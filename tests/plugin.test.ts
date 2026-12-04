import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const json = async (path: string) => JSON.parse(await readFile(join(root, path), "utf8"));

// The Claude Code plugin ships the same version as the CLIs; a release bumps all three.
test("plugin.json version matches package.json and version.ts", async () => {
  const pkg = await json("package.json");
  const plugin = await json("plugin/.claude-plugin/plugin.json");
  const ts = await readFile(join(root, "src/lib/version.ts"), "utf8");
  expect(plugin.version).toBe(pkg.version);
  expect(ts).toContain(`"${pkg.version}"`);
});

test("marketplace lists the plugin from ./plugin", async () => {
  const market = await json(".claude-plugin/marketplace.json");
  expect(market.plugins.map((p: { name: string; source: string }) => [p.name, p.source]))
    .toEqual([["ccmeter", "./plugin"]]);
});
