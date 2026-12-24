import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A locked login Keychain puts a password dialog on screen for every program that
// reads it, and a scheduled run waits behind it forever. Stand-in tools here record
// each Keychain read; the lock state is whatever the osascript stand-in prints.

async function run(state: string, env: Record<string, string> = {}, files = true) {
  const home = await mkdtemp(join(tmpdir(), "ccmeter-keychain-test-"));
  try {
    const bin = async (name: string, body: string) => {
      await writeFile(join(home, name), `#!/bin/sh\n${body}\n`);
      await chmod(join(home, name), 0o755);
    };
    await writeFile(join(home, "calls"), "");
    await bin("osascript", `echo osascript >> "$HOME/calls"; echo "${state}"`);
    await bin("security", 'echo security >> "$HOME/calls"; exit 44');
    await bin("claude", 'echo claude >> "$HOME/calls"');
    await bin("agy", 'echo "agy file=$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" >> "$HOME/calls"; echo "Error: Please sign in" >&2; exit 1');
    if (files) {
      await mkdir(join(home, ".claude"));
      await writeFile(join(home, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "t" } }));
    }
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/ccmeter.ts"), "--json"], {
      // An unreachable proxy: a found token fails at the network, not at Anthropic.
      env: { HOME: home, PATH: `${home}:/bin`, XDG_STATE_HOME: home, CCMETER_NO_HISTORY: "1", CCMETER_CODEX_DAEMON: "0", HTTPS_PROXY: "http://127.0.0.1:9", ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [, stdout] = await Promise.all([child.exited, child.stdout.text()]);
    return { calls: (await readFile(join(home, "calls"), "utf8")).trim().split("\n"), stdout };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const mac = test.if(process.platform === "darwin");

mac("locked, in the background: nothing reads the Keychain, and the files stand in", async () => {
  const { calls, stdout } = await run("0 2");
  expect(calls).not.toContain("security");
  expect(calls).not.toContain("claude");
  expect(calls.filter((c) => c.startsWith("agy"))).not.toContain("agy file=");
  expect(calls).toContain("agy file=true");
  expect(calls.filter((c) => c === "osascript")).toHaveLength(1);
  expect(stdout).not.toContain("Keychain is locked"); // the file's token was tried
});

mac("locked, and no sign-in file: the error says what to do", async () => {
  expect((await run("0 2", {}, false)).stdout).toContain("the login Keychain is locked");
});

mac("unlocked, or a state that can't be read: the Keychain is used as before", async () => {
  for (const state of ["0 7", "-25307 0", ""]) {
    const { calls } = await run(state);
    expect(calls).toContain("security");
    expect(calls).toContain("agy file=");
  }
});

mac("over ssh the read fails by itself, so nothing is skipped", async () => {
  const { calls } = await run("0 2", { SSH_CONNECTION: "1" });
  expect(calls).toContain("security");
  expect(calls).not.toContain("osascript");
});
