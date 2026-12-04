import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { VERSION } from "../src/lib/version.ts";

const root = join(import.meta.dir, "..");
const json = async (path: string) => JSON.parse(await readFile(join(root, path), "utf8"));

// The plugin ships the same version as the CLIs, so a release (skill-only ones too)
// bumps package.json, version.ts and plugin.json together; installs update on a bump.
test("plugin.json version matches the CLIs' version", async () => {
  const pkg = await json("package.json");
  const plugin = await json("plugin/.claude-plugin/plugin.json");
  expect(VERSION).toBe(pkg.version);
  expect(plugin.version).toBe(pkg.version);
});

// README documents `/plugin install ccmeter --marketplace ramsrib/ccmeter`, i.e. ccmeter@ccmeter.
test("marketplace lists the plugin under the documented install id", async () => {
  const market = await json(".claude-plugin/marketplace.json");
  const plugin = await json("plugin/.claude-plugin/plugin.json");
  expect(market.name).toBe("ccmeter");
  expect(market.plugins).toHaveLength(1);
  expect(market.plugins[0].name).toBe(plugin.name);
  expect(market.plugins[0].source).toBe("./plugin");
});
