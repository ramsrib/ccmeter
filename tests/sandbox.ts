import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const REPO = join(import.meta.dir, "..");
export const HOUR = 3600_000;
export const DAY = 24 * HOUR;
export const iso = (t: number) => new Date(t).toISOString();
export const lines = (...rows: object[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

export interface Sandbox {
  home: string;
  put: (path: string, data: string, mode?: number) => Promise<void>;
  /** Run a command; PATH holds only the sandbox and `path`, so no real CLI or Keychain is reached. */
  exec: (cmd: string[], opts?: { env?: Record<string, string>; cwd?: string; path?: string }) => Promise<{ code: number; out: string; err: string }>;
  /** Run a tool's source directly. */
  tool: (name: string, args: string[], env?: Record<string, string>, cwd?: string) => Promise<{ code: number; out: string; err: string }>;
}

/** A temporary HOME with stand-ins for the Keychain tools, removed afterwards. */
export async function sandbox(body: (s: Sandbox) => Promise<void>): Promise<void> {
  const home = await realpath(await mkdtemp(join(tmpdir(), "ccmeter-sandbox-")));
  const put: Sandbox["put"] = async (path, data, mode) => {
    const dest = join(home, path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, data, mode ? { mode } : undefined);
  };
  const exec: Sandbox["exec"] = async (cmd, { env = {}, cwd = home, path = "/bin" } = {}) => {
    const child = Bun.spawn(cmd, {
      cwd,
      env: { HOME: home, PATH: `${home}/bin:${path}`, XDG_STATE_HOME: join(home, "state"), CCMETER_CODEX_DAEMON: "0", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost", ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    return { code, out: out.trim(), err: err.trim() };
  };
  const tool: Sandbox["tool"] = (name, args, env, cwd) => exec([process.execPath, join(REPO, "src", `${name}.ts`), ...args], { env, cwd });
  try {
    await put("bin/security", "#!/bin/sh\nexit 44\n", 0o755);
    await put("bin/osascript", "#!/bin/sh\necho '0 7'\n", 0o755);
    await body({ home, put, exec, tool });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
