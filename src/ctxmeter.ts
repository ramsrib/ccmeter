#!/usr/bin/env bun
/**
 * ctxmeter — how much of the context window this session has consumed.
 *
 * Claude Code exposes no API for this, so we read the session transcript. The
 * newest main-thread assistant message's `usage` block IS the current context:
 * everything resent on the next request plus what it just wrote.
 *
 *   used = input + cache_creation + cache_read + output
 *
 * Taking the *newest* message (not the max) is what makes this survive
 * compaction — after a compact the prompt shrinks and `cache_read` drops with it.
 *
 * Window size is not recorded in the transcript, so it comes from the recorded
 * model: current and unknown ones run with 1M by default, Opus 4.6 and Sonnet 4.6 only when
 * the configured model carries a `[1m]` suffix. It self-corrects if the observed
 * usage proves the window must be larger.
 *
 * Flags: --json | --limit N | --threshold N (exit 1 at/above N%) | --transcript P
 */
import { VERSION } from "./lib/version.ts";
import { parseArgs } from "node:util";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { open, readFile, stat } from "node:fs/promises";
import { claudeDir } from "./lib/dirs.ts";
import { jsonlOneLevel } from "./lib/walk.ts";
import { bar, colorEnabled, humanAgo, makeStyle, pct, severityColor, type Style } from "./lib/format.ts";

const SMALL_WINDOW = 200_000;
const LARGE_WINDOW = 1_000_000;

interface Ctx {
  ok: boolean;
  error?: string;
  used?: number;
  limit?: number;
  pct?: number;
  model?: string;
  transcript?: string;
  inferredLimit?: boolean; // limit was bumped because `used` exceeded it
  usedWithOutput?: number; // `used` plus the last reply, which the next request resends
  session?: string; // transcript basename = session id
  project?: string; // project dir the session belongs to
  resolvedBy?: "transcript" | "session" | "env" | "guess";
}

/** `-Users-sriram-Projects-mentes-ai-mentes-web` → `mentes-web`; `subagents` stays. */
function projectLabel(transcript: string): string {
  const dir = transcript.split("/").slice(-2, -1)[0] ?? "";
  if (!dir.startsWith("-")) return dir;
  return dir.split("-").filter(Boolean).pop() ?? dir;
}

function sessionId(transcript: string): string {
  return (transcript.split("/").pop() ?? "").replace(/\.jsonl$/, "");
}

/** Claude Code's name for a directory under projects/. */
const slugOf = (dir: string) => dir.replace(/[^a-zA-Z0-9]/g, "-");

/** The directory below `dir` whose slug is `slug`, without the leading "-". */
function dirOfSlug(slug: string, dir = "/"): string | undefined {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  for (const name of names) {
    const s = slugOf(name);
    if (s === slug) return join(dir, name);
    const found = slug.startsWith(`${s}-`) ? dirOfSlug(slug.slice(s.length + 1), join(dir, name)) : undefined;
    if (found) return found;
  }
  return undefined;
}

/**
 * The session's project, whose settings it runs with: the directory its transcript's
 * folder is named after. A `cd` in the session's shell changes the recorded cwd, not
 * the project, so that is usually the last cwd or a parent of it. `/cd` does change the
 * project and moves the transcript there, with an older cwd until the next reply; then
 * the folder's name is looked up on disk.
 */
function projectDir(transcript: string, cwd: string): string {
  const slug = basename(dirname(transcript));
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (slugOf(dir) === slug) return dir;
    if (dir === dirname(dir)) return (slug.startsWith("-") && dirOfSlug(slug.slice(1))) || cwd;
  }
}

/** The repository `dir` is in, by its main checkout, where Claude Code keeps the local settings. */
function mainCheckout(dir: string): string | undefined {
  for (; ; dir = dirname(dir)) {
    const git = join(dir, ".git");
    if (existsSync(git)) {
      try {
        // Relative to the worktree when git was told to link them that way.
        return resolve(dir, readFileSync(git, "utf8").match(/^gitdir: (.*)\/\.git\/worktrees\//)?.[1] ?? "");
      } catch {
        return dir; // a directory: not a worktree
      }
    }
    if (dir === dirname(dir)) return undefined;
  }
}

/** The settings files of a session started in `project`, by precedence: local, project, user. */
function settingsFiles(project: string): string[] {
  const root = mainCheckout(project);
  return [
    ...(root && root !== homedir() ? [join(root, ".claude", "settings.local.json")] : []),
    join(project, ".claude", "settings.local.json"),
    join(project, ".claude", "settings.json"),
    join(claudeDir(), "settings.json"),
  ];
}

/** What's in the settings files, in their order; {} for one that is missing or malformed. */
function readSettings(files: string[]): any[] {
  return files.map((p) => {
    try {
      return JSON.parse(readFileSync(p, "utf8")) ?? {};
    } catch {
      return {};
    }
  });
}

/** The first value `pick` finds in the settings. */
function setting(settings: any[], pick: (settings: any) => unknown): string | undefined {
  for (const s of settings) {
    const value = pick(s);
    if (value != null) return String(value);
  }
  return undefined;
}

// The first version of each family that runs with the 1M window without a `[1m]`
// suffix (https://code.claude.com/docs/en/model-config, "Extended context", 2026-12-28).
const LARGE_SINCE: Record<string, number> = { fable: 0, mythos: 0, opus: 407, sonnet: 500, haiku: 505 };

// The families an alias can run as; `[1m]` on it counts for those (same page, "Model aliases").
const ALIASES: Record<string, string[]> = {
  opus: ["opus"], best: ["opus"], sonnet: ["sonnet"], opusplan: ["opus", "sonnet"], default: ["opus", "sonnet"],
};

/** Family and version of a Claude model id: "claude-opus-4-8" is opus 408; a date is no minor version. */
function modelVersion(id: string | undefined): { family: string; version: number } | undefined {
  const m = id?.match(/claude-(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?!\d)/);
  return m ? { family: m[1]!, version: Number(m[2]) * 100 + Number(m[3] ?? 0) } : undefined;
}

const isClaude = (id: string | undefined) => !!modelVersion(id) || /claude-(3|mythos)/.test(id ?? "");

const bare = (s: unknown) => (typeof s === "string" ? s.replace(/\[1m\]$/i, "") : undefined);

/**
 * The Claude model Claude Code takes `id` for: the one a `modelOverrides` entry maps to it,
 * or that a `modelPicker` row says it behaves as; else `id` itself. `[1m]` is no part of an id.
 */
function claudeModel(id: string | undefined, settings: any[]): string | undefined {
  const wanted = bare(id);
  if (!wanted) return id;
  // Entries merge over the files, the nearest file's winning.
  const overrides = Object.assign({}, ...settings.map((s) => s.modelOverrides).reverse());
  const mapped = Object.keys(overrides).find((model) => isClaude(model) && bare(overrides[model]) === wanted);
  if (mapped) return mapped;
  // Of these files Claude Code reads the picker from the user's only, the last one.
  const rows = settings.at(-1)?.modelPicker?.options;
  const behavesAs = Array.isArray(rows) ? rows.find((row) => bare(row?.model) === wanted)?.behavesAs : undefined;
  return isClaude(behavesAs) ? behavesAs : id;
}

/**
 * The context window Claude Code gives a session that recorded `model` and runs in
 * `project`, by the rules of https://code.claude.com/docs/en/model-config. `declared`:
 * the user named the size, so usage above it doesn't prove it wrong.
 */
function windowOf(model: string | undefined, project: string, session: string): { limit: number; declared?: boolean } {
  const settings = readSettings(settingsFiles(project));
  // Claude Code puts a settings file's `env` over the shell's. This process's environment
  // is the shell's too, unless it was inherited from another session.
  const caller = process.env.CLAUDE_CODE_SESSION_ID;
  const env = (name: string) =>
    setting(settings, (s) => s.env?.[name]) ?? (!caller || caller === session ? process.env[name] : undefined);
  const on = (name: string) => /^(1|true|yes|on)$/i.test(env(name) ?? "");

  const actual = claudeModel(model, settings);
  const recorded = modelVersion(actual);
  const named = env("ANTHROPIC_MODEL") ?? setting(settings, (s) => s.model);
  const configured = claudeModel(named, settings);
  const off = on("CLAUDE_CODE_DISABLE_1M_CONTEXT");
  const large = !off && /\[1m\]/i.test(named ?? "");
  const cap = Number(env("CLAUDE_CODE_MAX_CONTEXT_TOKENS")?.replace(/_/g, ""));
  const capped = { limit: cap, declared: true };
  const hasCap = cap > 0 && Number.isFinite(cap);

  // An id Claude Code doesn't know has 1M (since v2.1.323) or the cap, which its own `[1m]` overrules.
  if (!isClaude(actual)) {
    if (hasCap && (on("DISABLE_COMPACT") || !(large && bare(named) === model))) return capped;
    return { limit: off ? SMALL_WINDOW : LARGE_WINDOW };
  }
  // For a model it knows, the cap counts only with compaction off.
  if (hasCap && on("DISABLE_COMPACT")) return capped;

  // The suffix is on the configured model, which counts only when it is the one recorded
  // here: the same version, or for an alias ("opus[1m]") a family it runs as.
  const exact = modelVersion(configured);
  const same = exact
    ? exact.family === recorded?.family && exact.version === recorded.version
    : ALIASES[bare(named)?.toLowerCase() ?? ""]?.includes(recorded?.family ?? "");
  const native = recorded ? recorded.version >= LARGE_SINCE[recorded.family]! : /claude-mythos/.test(actual ?? "");
  return { limit: !off && (native || (large && same)) ? LARGE_WINDOW : SMALL_WINDOW };
}

const PROJECTS = join(claudeDir(), "projects");

async function transcriptForSession(id: string): Promise<string | null> {
  if (!existsSync(PROJECTS)) return null;
  const hits = await jsonlOneLevel(PROJECTS, (name) => name === `${id}.jsonl`);
  return hits[0] ?? null;
}

/** Every transcript, newest first. Used by --all and by the cwd fallback. */
async function allTranscripts(): Promise<{ path: string; mtime: number }[]> {
  if (!existsSync(PROJECTS)) return [];
  const out: { path: string; mtime: number }[] = [];
  for (const p of await jsonlOneLevel(PROJECTS)) {
    try {
      out.push({ path: p, mtime: statSync(p).mtimeMs });
    } catch {
      // deleted mid-scan
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/**
 * Inside a session `CLAUDE_CODE_SESSION_ID` names it exactly (and a session with
 * no transcript yet has no reading: another session's would answer for it); hooks
 * pass `--transcript`. From a bare terminal neither exists, so we guess the newest
 * transcript for this cwd — with many agents running that is a coin flip, so the
 * caller reports `resolvedBy: "guess"` and prints which session it landed on.
 */
async function findTranscript(): Promise<{ path: string; how: Ctx["resolvedBy"] } | null> {
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  if (id) {
    const p = await transcriptForSession(id);
    return p ? { path: p, how: "env" } : null;
  }

  // Claude Code slugifies the session's cwd (usually a repo root) by replacing
  // every non-alphanumeric run with "-". We may be in a subdirectory of it, so
  // walk up until a project dir matches.
  const transcripts = await allTranscripts();
  const home = homedir();
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const prefix = join(PROJECTS, slugOf(dir)) + "/";
    const newest = transcripts.find((t) => t.path.startsWith(prefix));
    if (newest) return { path: newest.path, how: "guess" };
    if (dir === home || dir === dirname(dir)) break;
  }
  return null;
}

/**
 * The record we want is the last one, and transcripts run to megabytes — this
 * runs on every tool call, so read a tail slice first and only fall back to the
 * whole file if the tail happens to hold no usable message. Slicing mid-record
 * is safe: the leading partial line fails JSON.parse and is skipped.
 */
const TAIL_BYTES = 512 * 1024;

/** The last TAIL_BYTES of a file, without pulling the whole thing into memory. */
async function readTail(path: string, size: number): Promise<string> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.allocUnsafe(TAIL_BYTES);
    const { bytesRead } = await fh.read(buf, 0, TAIL_BYTES, size - TAIL_BYTES);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fh.close();
  }
}

async function readContext(transcript: string, limitOverride?: number): Promise<Ctx> {
  let ctx: Ctx;
  try {
    const size = (await stat(transcript)).size;
    const tail = size <= TAIL_BYTES ? await readFile(transcript, "utf8") : await readTail(transcript, size);
    ctx = scan(tail, transcript, limitOverride);
    if (!ctx.ok && size > TAIL_BYTES) ctx = scan(await readFile(transcript, "utf8"), transcript, limitOverride);
  } catch (e) {
    return { ok: false, error: `unreadable transcript: ${(e as Error).message}` };
  }
  return ctx;
}

const NO_REPLY = "no assistant message with usage yet";

function scan(text: string, transcript: string, limitOverride?: number): Ctx {
  // Walk backwards: the newest usable assistant message is the live context.
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !(line.includes('"usage"') || line.includes('"compact_boundary"'))) continue;
    let rec: any;
    try {
      rec = JSON.parse(line);
    } catch {
      continue; // partial line (transcript is appended to live)
    }
    if (rec.isSidechain) continue; // subagents have their own windows
    // Compacted, and no reply since: the usage above is the old context's. The boundary's
    // own postTokens leaves out the system prompt and tools (a third of the next prompt).
    if (rec.type === "system" && rec.subtype === "compact_boundary")
      return {
        ok: false,
        error: "compacted since the last reply; usage is known again after the next one",
        transcript,
        session: sessionId(transcript),
        project: projectLabel(transcript),
      };
    if (rec.type !== "assistant") continue;
    const u = rec.message?.usage;
    const model = rec.message?.model;
    if (!u || model === "<synthetic>") continue; // synthetic turns carry no real usage

    // Input-only, matching the `context_window.used_percentage` that Claude Code's
    // own statusLine reports — so this agrees with /context rather than quietly
    // reading a few percent higher. The last reply is reported separately: it is
    // not in the window yet, but the next request resends it.
    const used =
      (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
    const usedWithOutput = used + (u.output_tokens ?? 0);

    // A window we thought was 200k but that holds >200k was always the big one.
    const window = limitOverride
      ? { limit: limitOverride, declared: true }
      : windowOf(model, rec.cwd ? projectDir(transcript, rec.cwd) : process.cwd(), sessionId(transcript));
    let limit = window.limit;
    const inferredLimit = !window.declared && usedWithOutput > limit;
    if (inferredLimit) limit = LARGE_WINDOW;

    return {
      ok: true,
      used,
      limit,
      pct: (used / limit) * 100,
      model,
      transcript,
      inferredLimit,
      usedWithOutput,
      session: sessionId(transcript),
      project: projectLabel(transcript),
    };
  }
  return {
    ok: false,
    error: NO_REPLY,
    transcript,
    session: sessionId(transcript),
    project: projectLabel(transcript),
  };
}

const HELP = `ctxmeter — context-window usage for a Claude Code session

usage: ctxmeter [--all] [--session ID] [--transcript PATH] [--json]
                [--limit N] [--threshold N] [--no-color]

  --all          sessions active in the last 24h, newest first (several agents)
  --since N      with --all: look back N hours instead of 24
  --session ID   a specific session id
  --transcript P a specific transcript file (what hooks pass)
  --json         machine-readable JSON
  --limit N      context window size in tokens (default: from the session's model)
  --threshold N  exit 1 when usage is at/above N% (for hooks and guards);
                 with --all, when any session is (2 when none is but one is unknown)
  --no-color     disable ANSI color
  -h, --help     show this help
  -V, --version  print the version

Run inside a session (reads $CLAUDE_CODE_SESSION_ID) or from a hook (--transcript).
From a plain terminal neither exists, so it falls back to the newest transcript for
the current directory and labels the row with the session it picked. With several
agents running, prefer --all or --session.

Exit: 0 normal, 1 at/above --threshold, 2 usage could not be determined.`;

function renderRow(style: Style, ctx: Ctx, opts: { showSession: boolean; ageMs?: number }): string {
  const col = severityColor(style, ctx.pct!);
  const k = (n: number) => `${Math.round(n / 1000)}k`;
  const label = opts.showSession
    ? style.gray(`${ctx.session!.slice(0, 8)} ${(ctx.project ?? "").slice(0, 16).padEnd(16)}`)
    : style.gray("context".padEnd(9));
  const notes = [`${k(ctx.used!)} / ${k(ctx.limit!)}`];
  if (opts.ageMs !== undefined) notes.push(humanAgo(opts.ageMs));
  if (ctx.inferredLimit) notes.push("limit inferred from usage");
  return `  ${label} ${col(pct(ctx.pct!).padStart(4))}  ${col(bar(ctx.pct!))}  ${style.dim(notes.join(" · "))}`;
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      json: { type: "boolean", default: false },
      "no-color": { type: "boolean", default: false },
      limit: { type: "string" },
      threshold: { type: "string" },
      transcript: { type: "string" },
      session: { type: "string" },
      all: { type: "boolean", default: false },
      since: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "V", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log(HELP);
    return;
  }
  if (values.version) {
    console.log(`ctxmeter ${VERSION}`);
    return;
  }

  const limitOverride = values.limit
    ? Number(values.limit)
    : process.env.CTXMETER_LIMIT
      ? Number(process.env.CTXMETER_LIMIT)
      : undefined;
  if (limitOverride !== undefined && (!Number.isFinite(limitOverride) || limitOverride <= 0)) {
    console.error("ctxmeter: --limit must be a positive number");
    process.exit(2);
  }

  // A threshold that can't be read must not pass as one that wasn't reached.
  const threshold = values.threshold === undefined ? undefined : Number(values.threshold.trim() || NaN);
  if (threshold !== undefined && !Number.isFinite(threshold)) {
    console.error(`ctxmeter: --threshold must be a number like 80, got "${values.threshold}"`);
    process.exit(2);
  }

  const style = makeStyle(values["no-color"] ? false : colorEnabled());
  const now = Date.now();

  if (values.all) {
    const idleMs = (values.since ? Number(values.since) : 24) * 3600_000;
    if (!Number.isFinite(idleMs) || idleMs <= 0) {
      console.error("ctxmeter: --since must be a positive number of hours");
      process.exit(2);
    }
    const rows = await allTranscripts();
    const fresh = rows.filter((r) => now - r.mtime <= idleMs);
    const results: Ctx[] = [];
    let unknown = 0; // compacted or unreadable; a session with no reply yet has used nothing to speak of
    for (const { path, mtime } of fresh) {
      const c = await readContext(path, limitOverride);
      if (!c.ok) {
        if (c.error !== NO_REPLY) {
          unknown++;
          console.error(`ctxmeter: ${sessionId(path).slice(0, 8)}: ${c.error}`);
        }
        continue;
      }
      results.push({ ...c, resolvedBy: "transcript" });
      if (!values.json) console.log(renderRow(style, c, { showSession: true, ageMs: now - mtime }));
    }
    if (values.json) console.log(JSON.stringify(results, null, 2));
    else {
      const omitted = rows.length - fresh.length;
      // Never let a filtered list read as "this is everything".
      if (omitted) console.log(style.dim(`  ${omitted} session(s) idle >${idleMs / 3600_000}h omitted (--since N)`));
      if (!results.length) console.error("ctxmeter: no sessions with usage in that window");
    }
    if (!results.length) process.exit(2);
    // exitCode, not exit(): a long --json list may still be on its way out.
    if (threshold !== undefined) process.exitCode = results.some((c) => c.pct! >= threshold) ? 1 : unknown ? 2 : 0;
    return;
  }

  let transcript: string | null = values.transcript ?? null;
  let how: Ctx["resolvedBy"] = values.transcript ? "transcript" : undefined;
  if (!transcript && values.session) {
    transcript = await transcriptForSession(values.session);
    how = "session";
    if (!transcript) {
      console.error(`ctxmeter: no transcript for session ${values.session}`);
      process.exit(2);
    }
  }
  if (!transcript) {
    const found = await findTranscript();
    if (found) ({ path: transcript, how } = found);
  }

  const ctx: Ctx = transcript
    ? { ...(await readContext(transcript, limitOverride)), resolvedBy: how }
    : { ok: false, error: process.env.CLAUDE_CODE_SESSION_ID
        ? `no transcript for this session (${process.env.CLAUDE_CODE_SESSION_ID}) yet`
        : "no transcript found (run inside a session, or pass --session/--transcript)" };

  if (values.json) {
    console.log(JSON.stringify(ctx, null, 2));
  } else if (!ctx.ok) {
    console.error(`ctxmeter: ${ctx.error}`);
  } else {
    // A guessed session must never look authoritative — name it.
    console.log(renderRow(style, ctx, { showSession: ctx.resolvedBy === "guess" }));
    if (ctx.resolvedBy === "guess")
      console.log(style.dim(`  (guessed from cwd; several agents may be running — try --all)`));
  }

  // Usage we could not determine must never read as "plenty of room".
  if (!ctx.ok) process.exit(2);
  if (threshold !== undefined && ctx.pct! >= threshold) process.exit(1);
}

main().catch((e) => {
  console.error(`ctxmeter: ${(e as Error).message}`);
  process.exit(2);
});
