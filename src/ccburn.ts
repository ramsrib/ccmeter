#!/usr/bin/env bun
/**
 * ccburn — where the Claude, Codex and Gemini subscription usage went.
 *
 * ccmeter says how much of each window is spent; this says on what. It reads
 * local usage records:
 *
 *   Claude : every transcript under ~/.claude/projects (subagents included)
 *            records each API message's model and token usage. There are no
 *            percentages there, so spend is priced at Anthropic's API rates —
 *            an estimate of the share, not the subscription's own accounting.
 *   Codex  : every rollout (.jsonl or .jsonl.zst) under ~/.codex/sessions records
 *            each turn's tokens next to the account-wide weekly percentage.
 *            Each rise is split across the tokens spent since the previous
 *            reading, so Codex shares are in real weekly-window points. Tokens
 *            are also priced at OpenAI's standard API rates, an estimate like
 *            Claude's, for comparison in USD.
 *   Gemini : Antigravity CLI and desktop SQLite snapshots supply step usage,
 *            model names and conversation workspaces. Each rise in ccmeter's
 *            weekly samples is split by tokens within its own model group.
 *            Published Gemini API rates supply USD estimates where available.
 *
 * Sessions that run a GPT model through a gateway (claude-proxy --model
 * gpt-6-sol) log to Claude transcripts but spend Codex quota, so they're
 * counted under Codex.
 *
 * Flags:  --since 6h|2d|ISO  --by project|model|caller  --model NAME  --top N  --timeline
 *         --claude | --codex | --gemini  --json  --no-color  -h/--help
 */
import { VERSION } from "./lib/version.ts";
import { parseArgs } from "node:util";
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { readAntigravity, type AntigravityUsage } from "./lib/antigravity.ts";
import { claudeDir, claudeLogin, codexDir } from "./lib/dirs.ts";
import { readHistory, type HistoryEntry } from "./lib/history.ts";
import { stringifyJson } from "./lib/json.ts";
import { codexPlanLabel, colorEnabled, makeStyle, type Style } from "./lib/format.ts";
import { jsonlRecursive, readJsonl } from "./lib/walk.ts";

const HOME = homedir();
const WEEK_MS = 7 * 24 * 3600 * 1000;

// ------------------------------------------------------------------ pricing

// USD per million tokens at Anthropic's API rates (as of 2026-12-28). Only the
// ratios matter here; they turn a mix of models and cache behaviour into one
// comparable number. First match wins, so longer prefixes come first.
interface Price {
  input: number;
  output: number;
  cacheRead: number;
}
const PRICES: [string, Price][] = [
  ["claude-fable-5-2", { input: 8, output: 40, cacheRead: 0.2 }],
  ["claude-mythos-5-2", { input: 8, output: 40, cacheRead: 0.2 }],
  ["claude-fable-5-1", { input: 10, output: 50, cacheRead: 0.25 }],
  ["claude-mythos-5-1", { input: 10, output: 50, cacheRead: 0.25 }],
  ["claude-fable", { input: 10, output: 50, cacheRead: 1 }],
  ["claude-mythos", { input: 10, output: 50, cacheRead: 1 }],
  ["claude-opus-5-6", { input: 4, output: 20, cacheRead: 0.2 }],
  ["claude-opus-5-5", { input: 4, output: 20, cacheRead: 0.2 }],
  ["claude-opus", { input: 5, output: 25, cacheRead: 0.5 }],
  ["claude-sonnet-5-6", { input: 2, output: 10, cacheRead: 0.1 }],
  ["claude-sonnet-5-5", { input: 2, output: 10, cacheRead: 0.1 }],
  ["claude-sonnet-5", { input: 2, output: 10, cacheRead: 0.2 }],
  ["claude-sonnet", { input: 3, output: 15, cacheRead: 0.3 }],
  ["claude-haiku-5-5", { input: 0.1, output: 0.5, cacheRead: 0.01 }],
  ["claude-haiku", { input: 1, output: 5, cacheRead: 0.1 }],
];
const UNKNOWN_CLAUDE = PRICES.find(([p]) => p === "claude-opus-5-6")![1];

function claudePrice(model: string, promptTokens: number): Price {
  const bare = model.replace(/\[1m\]$/, "").replace(/^[a-z]+\//, ""); // "work/claude-…" prefixes
  // The one Claude model with a prompt-size tier: every rate is 5x above 100K input tokens.
  if (bare.startsWith("claude-haiku-5-5") && promptTokens > 100_000) return { input: 0.5, output: 2.5, cacheRead: 0.05 };
  return PRICES.find(([p]) => bare.startsWith(p))?.[1] ?? UNKNOWN_CLAUDE;
}

// USD per million tokens at OpenAI's standard API rates (as of 2026-12-28).
// https://developers.openai.com/api/docs/pricing
// First match wins, so longer prefixes come first. Requests above 272K input
// tokens use 2x input/cache and 1.5x output rates for the entire request.
const CODEX_PRICES: [string, Price][] = [
  ["gpt-6.3-astra", { input: 8, cacheRead: 0.4, output: 40 }],
  ["gpt-6.2-astra", { input: 8, cacheRead: 0.4, output: 40 }],
  ["gpt-6.2-sol", { input: 2, cacheRead: 0.1, output: 10 }],
  ["gpt-6.1-terra", { input: 1, cacheRead: 0.05, output: 5 }],
  ["gpt-6.1-sol", { input: 2, cacheRead: 0.1, output: 10 }],
  ["gpt-6-astra", { input: 10, cacheRead: 1, output: 50 }],
  ["gpt-6-luna", { input: 0.1, cacheRead: 0.01, output: 0.5 }],
  ["gpt-6-sol", { input: 2, cacheRead: 0.2, output: 10 }],
  ["gpt-5.6-sol", { input: 4, cacheRead: 0.4, output: 20 }],
  ["gpt-5.6-terra", { input: 2, cacheRead: 0.2, output: 12 }],
  ["gpt-5.6-luna", { input: 0.2, cacheRead: 0.02, output: 1.2 }],
  ["gpt-5.5", { input: 5, cacheRead: 0.5, output: 30 }],
];
// Explicit fallback for unknown models: estimate at gpt-6.1-sol rates.
const UNKNOWN_CODEX = CODEX_PRICES.find(([p]) => p === "gpt-6.1-sol")![1];

function codexUsd(model: string, fresh: number, cached: number, output: number, promptTokens = 0): number {
  const bare = model.replace(/^[a-z]+\//, "");
  const pr = CODEX_PRICES.find(([p]) => bare.startsWith(p))?.[1] ?? UNKNOWN_CODEX;
  const long = promptTokens > 272_000;
  return ((fresh * pr.input + cached * pr.cacheRead) * (long ? 2 : 1) + output * pr.output * (long ? 1.5 : 1)) / 1e6;
}

// These weights only decide how each weekly rise is split between turns. They
// follow the model's API price: price-blind token weights blamed gpt-6-luna (the
// $0.10/M tab-title namer) for a fifth of a week that astra and sol spent.
const codexUnits = (model: string, fresh: number, cached: number, output: number) =>
  codexUsd(model, fresh, cached, output) * 1e6;

// Standard paid text rates in USD per million tokens, with dated changes from
// https://ai.google.dev/gemini-api/docs/pricing. Output already includes thinking.
function geminiUsd(model: string, t: number, usage: AntigravityUsage): number | undefined {
  let price: Price;
  switch (model) {
    case "gemini-4-neon":
      price = { input: 3, output: 15, cacheRead: 0.15 };
      break;
    case "gemini-4-argon":
    case "gemini-4-carbon":
      price = t < Date.UTC(2026, 11, 1)
        ? { input: 2, output: 10, cacheRead: 0.1 }
        : { input: 4, output: 20, cacheRead: 0.2 };
      break;
    case "gemini-4-hydrogen":
      price = { input: 1.5, output: 7.5, cacheRead: 0.075 };
      break;
    case "gemini-3.8-flash":
    case "gemini-3.8-flash-n": // Antigravity's recorded name for Gemini 3.8 Flash
    case "gemini-3.6-flash":
      price = t < Date.UTC(2027, 0, 1)
        ? { input: 0.75, output: 3.75, cacheRead: 0.075 }
        : { input: 1.5, output: 7.5, cacheRead: 0.15 };
      break;
    case "gemini-3.1-pro-preview":
    case "gemini-3.1-pro-preview-customtools":
      price = usage.input_tokens + usage.cache_read_tokens <= 200_000
        ? { input: 2, output: 12, cacheRead: 0.2 }
        : { input: 4, output: 18, cacheRead: 0.4 };
      break;
    default:
      return;
  }
  return (price.input * usage.input_tokens + price.output * usage.output_tokens +
    price.cacheRead * usage.cache_read_tokens) / 1e6;
}

// ------------------------------------------------------------------ records

type Provider = "claude" | "codex" | "gemini";

interface Amount {
  cost: number; // Claude: USD · Codex: weighted tokens · Gemini: tokens including cached input
  usd?: number; // omitted when an API price is unavailable
  points: number; // attributed weekly-window points
  usage?: AntigravityUsage;
}

/** One API call's worth of spend. */
interface Spend extends Amount {
  t: number; // epoch ms
  provider: Provider;
  session: string;
  caller: string; // main, subagent:<type>, codex exec, …
  model: string;
  tokens?: { input: number; cacheWrite: number; cacheRead: number; output: number };
  account?: string; // codex: the ChatGPT account the rollout ran under ("" when unrecorded)
  geminiGroup?: string;
}

interface SessionInfo {
  provider: Provider;
  project: string;
  caller: string;
  prompt: string;
}

interface WeeklyReading {
  t: number;
  pct: number;
  resetsAt: number | null; // epoch ms
}

/** A Codex weekly reading, straight from a rollout. */
interface Reading extends WeeklyReading {
  account: string; // whose meter this is; "" when the rollout doesn't record it
}

// ------------------------------------------------------------------ helpers

/** "mentes-ai/mentes-runtime", with worktree and temp-dir noise folded away. */
function projectOf(cwd: string | undefined): string {
  if (!cwd) return "?";
  let p = cwd.replace(/\/\.(claude|codex)\/worktrees\/[^/]+.*$/, "").replace(/-wt-[0-9a-f]{3,}$/, "");
  if (/^\/(private\/)?(var\/folders|tmp)\//.test(p)) return "(temp dir)";
  if (p === "/") return "/";
  if (p.startsWith(join(HOME, "Projects") + "/")) return p.slice(join(HOME, "Projects").length + 1);
  if (p.startsWith(HOME)) return "~" + p.slice(HOME.length);
  return p;
}

/** The first thing a person (or a calling agent) asked, on one line. */
function promptText(content: unknown): string | null {
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join(" ")
        : "";
  const t = text.replace(/\s+/g, " ").trim();
  // Harness-injected turns: reminders, command wrappers, AGENTS.md, environment blocks.
  if (!t || t.startsWith("<") || t.startsWith("# AGENTS.md") || t.startsWith("Caveat:")) return null;
  return t.slice(0, 160);
}

function parseSince(s: string, now = Date.now()): number {
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([mhdw])$/);
  if (m) return now - Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3, w: WEEK_MS }[m[2] as "m" | "h" | "d" | "w"];
  // A bare date is midnight here; Date.parse alone would take it as midnight UTC.
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00` : s);
  if (Number.isFinite(t)) return t;
  throw new Error(`--since: expected 6h, 2d, 1w or a date, got "${s}"`);
}

async function filesSince(root: string, sinceMs: number): Promise<string[]> {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const p of await jsonlRecursive(root)) {
    try {
      if (statSync(p).mtimeMs >= sinceMs) out.push(p);
    } catch {
      // deleted mid-scan
    }
  }
  return out;
}

// ------------------------------------------------------------------ Claude

async function collectClaude(sinceMs: number, sessions: Map<string, SessionInfo>): Promise<Spend[]> {
  const out: Spend[] = [];
  const seen = new Set<string>(); // a message is logged once per content block
  for (const path of await filesSince(join(claudeDir(), "projects"), sinceMs)) {
    const sub = basename(dirname(path)) === "subagents";
    let caller = "main";
    if (sub) {
      try {
        const meta = JSON.parse(await readFile(path.replace(/\.jsonl(?:\.zst)?$/, ".meta.json"), "utf8"));
        caller = `subagent:${meta.agentType ?? "?"}`;
      } catch {
        caller = "subagent";
      }
    }
    let text: string;
    try {
      text = await readJsonl(path);
    } catch {
      continue;
    }
    let promptSeen = sub; // a subagent's prompt is its caller's business
    for (const line of text.split("\n")) {
      const isUsage = line.includes('"usage"');
      if (!isUsage && (promptSeen || !line.includes('"type":"user"'))) continue;
      let rec: any;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const session: string | undefined = rec.sessionId;
      if (!session) continue;
      // Subagents share their parent's session id; the parent's transcript
      // names the session, whichever file happens to be read first.
      let info = sessions.get(session);
      if (!info || (!sub && info.caller !== "main")) {
        info = { provider: "claude", project: projectOf(rec.cwd), caller, prompt: info?.prompt ?? "" };
        sessions.set(session, info);
      }

      if (!promptSeen && rec.type === "user" && !rec.isSidechain) {
        const p = promptText(rec.message?.content);
        if (p) {
          info.prompt = p;
          promptSeen = true;
        }
        continue;
      }

      const msg = rec.message;
      const u = msg?.usage;
      if (rec.type !== "assistant" || !u || !msg.model || msg.model === "<synthetic>") continue;
      const t = Date.parse(rec.timestamp);
      if (!(t >= sinceMs)) continue;
      // One message is logged once per content block, all with the same usage.
      // A per-line uuid would bill each block again, so fall back to the usage itself.
      const id = msg.id ?? `${rec.timestamp}|${msg.model}|${JSON.stringify(u)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      // Older Claude Code wrote subagent turns inline; they're subagent spend
      // wherever they're found, not whichever file the walk reached first.
      const spendCaller = rec.isSidechain && !sub ? "subagent" : caller;

      const input = u.input_tokens ?? 0;
      const cacheRead = u.cache_read_input_tokens ?? 0;
      const cacheWrite = u.cache_creation_input_tokens ?? 0;
      const write1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
      const output = u.output_tokens ?? 0;
      const tokens = { input, cacheWrite, cacheRead, output };
      const model: string = msg.model;

      if (!model.includes("claude")) {
        // A GPT model behind a gateway spends Codex quota and is recorded only
        // here. Anything else (Gemini, a local model) is neither provider's.
        if (!/^(?:[a-z]+\/)?(gpt|o\d|codex)/i.test(model)) continue;
        out.push({
          t,
          provider: "codex",
          session: `claude:${session}`,
          caller: "claude code (gateway)",
          model,
          cost: codexUnits(model, input + cacheWrite, cacheRead, output),
          usd: codexUsd(model, input + cacheWrite, cacheRead, output, input + cacheWrite + cacheRead),
          points: 0,
          tokens,
        });
        if (!sessions.has(`claude:${session}`))
          sessions.set(`claude:${session}`, { ...info, provider: "codex", caller: "claude code (gateway)" });
        continue;
      }
      const pr = claudePrice(model, input + cacheWrite + cacheRead);
      const cost =
        (input * pr.input +
          (cacheWrite - write1h) * pr.input * 1.25 +
          write1h * pr.input * 2 +
          cacheRead * pr.cacheRead +
          output * pr.output) /
        1e6;
      out.push({
        t, provider: "claude", session, caller: spendCaller,
        model: model.replace(/\[1m\]$/, ""), cost, usd: cost, points: 0, tokens,
      });
    }
  }
  return out;
}

// ------------------------------------------------------------------ Codex

/** Rate-limit readings and per-turn spend from the Codex rollouts. */
async function collectCodex(
  sinceMs: number,
  sessions: Map<string, SessionInfo>,
): Promise<{ spends: Spend[]; readings: Reading[]; plans: Map<string, string> }> {
  const spends: Spend[] = [];
  const readings: Reading[] = [];
  const plans = new Map<string, { plan: string; t: number }>(); // account → plan_type, latest by event time
  const seen = new Set<string>();
  // Prefer plain files if both encodings exist; only count each rollout once.
  // Archiving a session moves its rollout; what it spent stays spent.
  const paths = await Promise.all(["sessions", "archived_sessions"].map((d) => filesSince(join(codexDir(), d), sinceMs)));
  for (const path of paths.flat().sort((a, b) => (basename(a) < basename(b) ? -1 : 1))) {
    const session = basename(path).replace(/\.jsonl(?:\.zst)?$/, "");
    if (seen.has(session)) continue;
    let text: string;
    try {
      text = await readJsonl(path);
    } catch {
      continue;
    }
    seen.add(session);
    const first = spends.length;
    const info: SessionInfo = { provider: "codex", project: "?", caller: "?", prompt: "" };
    let model = "?";
    let account = "";
    let prev: { fresh: number; cached: number; output: number } | null = null;
    for (const line of text.split("\n")) {
      const head = line.slice(0, 160);
      const kind = head.includes('"session_meta"')
        ? "meta"
        : head.includes('"turn_context"')
          ? "turn"
          : line.includes('"token_count"')
            ? "count"
            : !info.prompt && (line.includes('"user_message"') || line.includes('"role":"user"'))
              ? "prompt"
              : null;
      if (!kind) continue;
      let rec: any;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const p = rec.payload ?? {};
      if (kind === "meta") {
        info.project = projectOf(p.cwd);
        // Reviews run in throwaway worktrees under $TMPDIR; the repo is still on record.
        const repo = String(p.git?.repository_url ?? "").match(/([^/:]+?)(\.git)?$/)?.[1];
        if (info.project === "(temp dir)" && repo) info.project = `repo:${repo}`;
        info.caller = String(p.originator ?? p.source ?? "?").replace(/_/g, " ");
        account = String(p.creator_account_id ?? "");
      } else if (kind === "turn") {
        if (p.model) model = p.model;
      } else if (kind === "prompt") {
        info.prompt = promptText(p.message ?? p.content) ?? "";
      } else {
        const t = Date.parse(rec.timestamp);
        const tot = p.info?.total_token_usage;
        if (tot) {
          const cur = {
            fresh: Math.max(0, (tot.input_tokens ?? 0) - (tot.cached_input_tokens ?? 0)),
            cached: tot.cached_input_tokens ?? 0,
            output: tot.output_tokens ?? 0,
          };
          // Differences of the running totals, not last_token_usage: Codex
          // re-emits a token_count with an unchanged total (46 of 4140 events
          // in one sample), and last_token_usage would bill those turns twice.
          // A total that falls means the counter restarted; count it afresh.
          const restarted = prev !== null && cur.fresh + cur.cached + cur.output < prev.fresh + prev.cached + prev.output;
          const d =
            prev && !restarted
              ? {
                  fresh: Math.max(0, cur.fresh - prev.fresh),
                  cached: Math.max(0, cur.cached - prev.cached),
                  output: Math.max(0, cur.output - prev.output),
                }
              : cur;
          prev = cur;
          if (t >= sinceMs && (d.fresh || d.cached || d.output))
            spends.push({
              t,
              provider: "codex",
              session,
              caller: "",
              model,
              cost: codexUnits(model, d.fresh, d.cached, d.output),
              usd: codexUsd(model, d.fresh, d.cached, d.output, p.info?.last_token_usage?.input_tokens),
              points: 0,
              tokens: { input: d.fresh, cacheWrite: 0, cacheRead: d.cached, output: d.output },
              account,
            });
        }
        const rl = p.rate_limits;
        if (rl && (!rl.limit_id || rl.limit_id === "codex") && Number.isFinite(t)) {
          if (account && rl.plan_type && t >= (plans.get(account)?.t ?? -Infinity))
            plans.set(account, { plan: String(rl.plan_type), t });
          for (const w of [rl.primary, rl.secondary])
            if (w && (w.window_minutes ?? 0) > 24 * 60 && typeof w.used_percent === "number")
              readings.push({ t, pct: w.used_percent, resetsAt: w.resets_at ? w.resets_at * 1000 : null, account });
        }
      }
    }
    sessions.set(session, info);
    // session_meta names the caller; turns logged before it was read get it too.
    for (let k = first; k < spends.length; k++) spends[k]!.caller = info.caller;
  }
  readings.sort((a, b) => a.t - b.t);
  return { spends, readings, plans: new Map([...plans].map(([a, p]) => [a, p.plan])) };
}

/**
 * The accounts in a window, from its readings and its calls. Each account's
 * meter is its own series, so with two accounts on one machine their
 * percentages must not be merged, and an account seen only on calls must not
 * take the other's rises. Rollouts that predate `creator_account_id` record
 * none; with a single known account they are taken to be that one.
 */
function codexAccounts(readings: Reading[], spends: Spend[] = []): string[] {
  return [...new Set([...readings.map((r) => r.account), ...spends.map((s) => s.account ?? "")].filter(Boolean))];
}

/** Fold "repo:mentes-web" into "mentes-ai/mentes-web" when that project shows up elsewhere. */
function resolveRepoProjects(sessions: Map<string, SessionInfo>): void {
  const byName = new Map<string, string>();
  for (const { project } of sessions.values())
    if (!project.startsWith("repo:")) byName.set(project.split("/").at(-1)!, project);
  for (const info of sessions.values())
    if (info.project.startsWith("repo:")) {
      const name = info.project.slice(5);
      info.project = byName.get(name) ?? name;
    }
}

/**
 * Split each rise in the weekly percentage across the spend that caused it, in
 * proportion to weighted tokens. Spend before the first reading has no baseline
 * to measure against and stays unallocated.
 *
 * Codex reports whole points, so a reading one point up covers everything since
 * the last rise, not just since the last reading. Splitting it over the latest
 * interval alone pinned rises on whatever ran just before the tick: the
 * tab-title namer, which fires every few minutes, took 15 points that way.
 *
 * Concurrent sessions also report slightly out of order (74, 73, 74), so the
 * baseline only moves up; counting each wobble back up as new usage attributed
 * more points than the window rose. A new window is recognised by its reset
 * time moving, not by the percentage dropping.
 */
function allocatePoints(spends: Spend[], readings: WeeklyReading[], carryUntilRise = true): void {
  const sorted = [...spends].sort((a, b) => a.t - b.t);
  let i = 0;
  let high: number | null = null;
  let window: number | null = null;
  let pending: Spend[] = [];
  for (const r of readings) {
    while (i < sorted.length && sorted[i]!.t <= r.t) pending.push(sorted[i++]!);
    const newWindow = window !== null && (r.resetsAt !== null
      ? Math.abs(r.resetsAt - window) > 3600e3
      : !carryUntilRise && r.pct === 0);
    if (r.resetsAt !== null || newWindow) window = r.resetsAt;
    if (high === null || newWindow) {
      // Nothing to measure the first reading against; after a reset the
      // points so far belong to spend we can't separate from the old window's.
      high = r.pct;
      pending = [];
      continue;
    }
    const rise = r.pct - high;
    if (rise <= 0) {
      if (!carryUntilRise) pending = [];
      continue;
    }
    high = r.pct;
    const units = pending.reduce((s, x) => s + x.cost, 0);
    if (units > 0) for (const x of pending) x.points += (rise * x.cost) / units;
    pending = [];
  }
}

// ------------------------------------------------------------------ Gemini

const GEMINI_MODELS = "Gemini Models";
const PARTNER_MODELS = "Claude and GPT models";

function collectGemini(since: number, sessions: Map<string, SessionInfo>): Spend[] {
  return readAntigravity(HOME, since).flatMap(({ id, workspace, caller, calls }) => {
    sessions.set(id, { provider: "gemini", project: projectOf(workspace), caller, prompt: "" });
    return calls.map(({ t, model, usage }) => ({
      t, model, usage, caller,
      provider: "gemini",
      session: id,
      geminiGroup: model.startsWith("gemini-") ? GEMINI_MODELS
        : /^(claude|gpt)-/.test(model) ? PARTNER_MODELS : undefined,
      cost: usage.total_tokens + usage.cache_read_tokens,
      usd: geminiUsd(model, t, usage),
      points: 0,
    }));
  });
}

function geminiWeekly(history: HistoryEntry[]): Map<string, WeeklyReading[]> {
  const groups = new Map<string, Map<number, WeeklyReading>>();
  for (const { at, gemini } of history) {
    const t = gemini?.captured_at_ms ?? gemini?.capturedAt ?? at;
    if (!Number.isFinite(t)) continue;
    for (const g of gemini?.groups ?? []) {
      if (!g.weekly || !Number.isFinite(g.weekly.pct)) continue;
      const rawReset = g.weekly.resets_at ?? g.weekly.resetsAt;
      const reset = typeof rawReset === "string" ? Date.parse(rawReset) : rawReset;
      const samples = groups.get(g.name) ?? new Map();
      // Several ccmeter calls can log the same cached reading.
      samples.set(t, { t, pct: g.weekly.pct, resetsAt: reset && reset > 0 ? reset : null });
      groups.set(g.name, samples);
    }
  }
  return new Map([...groups].map(([name, samples]) => [name, [...samples.values()].sort((a, b) => a.t - b.t)]));
}

// ------------------------------------------------------------------ report

interface Row extends Amount {
  key: string;
  calls: number;
  sessions: Set<string>;
}

function addSpend(sum: Amount, s: Spend): void {
  sum.cost += s.cost;
  sum.points += s.points;
  sum.usd = sum.usd === undefined || s.usd === undefined ? undefined : sum.usd + s.usd;
  if (!s.usage) return;
  if (!sum.usage) {
    sum.usage = { ...s.usage };
    return;
  }
  for (const token of Object.keys(s.usage) as (keyof AntigravityUsage)[]) sum.usage[token] += s.usage[token];
}

interface Report {
  provider: Provider;
  sinceMs: number;
  sinceWhy: string;
  model?: string; // --model filter, when given
  total: Amount & { calls: number };
  range?: { from: number; to: number }; // codex weekly % across the window, one account only
  accounts?: { id: string; plan: string; range?: { from: number; to: number } }[]; // codex
  weeklyGroups?: { name: string; range: { from: number; to: number }; points: number }[]; // Gemini
  groups: (Amount & { key: string; share: number; calls: number; sessions: number })[];
  sessions: (Amount & {
    id: string;
    fromMs: number;
    toMs: number;
    model: string;
    project: string;
    caller: string;
    prompt: string;
  })[];
  hours: (Amount & { hourMs: number; readings?: string })[];
}

function build(
  provider: Provider,
  spends: Spend[],
  sessions: Map<string, SessionInfo>,
  since: number,
  sinceWhy: string,
  by: string,
  top: number,
  readings: Reading[],
  history: HistoryEntry[],
  model?: string,
  plans: Map<string, string> = new Map(),
  accounts: string[] = [], // codex: those with anything in their window, found before any --model filter
): Report {
  const byPoints = provider === "codex" || (provider === "gemini" && spends.some((s) => s.points > 0));
  const metric = (x: Amount) => byPoints ? x.points : x.cost;
  const total: Report["total"] = { cost: 0, usd: 0, points: 0, calls: spends.length };
  const groups = new Map<string, Row>();
  const perSession = new Map<
    string,
    Amount & { from: number; to: number; sub: number; models: Map<string, number> }
  >();
  const hours = new Map<number, Amount>();

  for (const s of spends) {
    addSpend(total, s);
    const info = sessions.get(s.session);
    const key = by === "model" ? s.model : by === "caller" ? s.caller : (info?.project ?? "?");
    const g = groups.get(key) ?? { key, cost: 0, usd: 0, points: 0, calls: 0, sessions: new Set<string>() };
    addSpend(g, s);
    g.calls++;
    g.sessions.add(s.session);
    groups.set(key, g);

    const ps = perSession.get(s.session) ?? { from: s.t, to: s.t, cost: 0, usd: 0, points: 0, sub: 0, models: new Map() };
    if (s.caller.startsWith("subagent")) ps.sub += metric(s);
    ps.from = Math.min(ps.from, s.t);
    ps.to = Math.max(ps.to, s.t);
    addSpend(ps, s);
    ps.models.set(s.model, (ps.models.get(s.model) ?? 0) + s.cost);
    perSession.set(s.session, ps);

    const h = Math.floor(s.t / 3600e3) * 3600e3;
    const hb = hours.get(h) ?? { cost: 0, usd: 0, points: 0 };
    addSpend(hb, s);
    hours.set(h, hb);
  }

  const denom = metric(total) || 1;
  const report: Report = {
    provider,
    sinceMs: since,
    sinceWhy,
    ...(model ? { model } : {}),
    total,
    groups: [...groups.values()]
      .sort((a, b) => metric(b) - metric(a))
      .slice(0, top)
      .map((g) => ({
        key: g.key,
        share: (metric(g) / denom) * 100,
        cost: g.cost,
        usd: g.usd,
        points: g.points,
        calls: g.calls,
        sessions: g.sessions.size,
        usage: g.usage,
      })),
    sessions: [...perSession.entries()]
      .sort((a, b) => metric(b[1]) - metric(a[1]))
      .slice(0, top)
      .map(([id, ps]) => {
        const info = sessions.get(id);
        return {
          id,
          fromMs: ps.from,
          toMs: ps.to,
          model: [...ps.models.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "?",
          project: info?.project ?? "?",
          // A Claude session's own spend and its subagents' add up to one row.
          caller:
            provider === "claude"
              ? ps.sub > 0
                ? `main + subagents ${Math.round((ps.sub / (metric(ps) || 1)) * 100)}%`
                : (info?.caller ?? "?")
              : (info?.caller ?? "?"),
          prompt: info?.prompt ?? "",
          cost: ps.cost,
          usd: ps.usd,
          points: ps.points,
          usage: ps.usage,
        };
      }),
    hours: [...hours.entries()].sort((a, b) => a[0] - b[0]).map(([hourMs, v]) => ({ hourMs, ...v })),
  };

  // What the meters themselves read in each hour: Codex's own snapshots, and
  // for Claude whatever ccmeter logged.
  const span = (vals: number[]) => {
    const lo = Math.round(Math.min(...vals));
    const hi = Math.round(Math.max(...vals));
    return lo === hi ? `${lo}%` : `${lo}→${hi}%`;
  };
  const multi = accounts.length > 1;
  for (const h of report.hours) {
    const inHour = (t: number) => t >= Math.max(h.hourMs, since) && t < h.hourMs + 3600e3;
    if (provider === "codex") {
      const parts = (multi ? accounts : [null]).flatMap((a) => {
        const v = readings.filter((r) => inHour(r.t) && (a === null || r.account === a)).map((r) => r.pct);
        return v.length ? [a === null ? span(v) : `${codexPlanLabel(plans.get(a)) ?? "?"} ${a.slice(0, 8)} ${span(v)}`] : [];
      });
      if (parts.length) h.readings = `read weekly ${parts.join(" · ")}`;
    } else if (provider === "claude") {
      // The login and each gateway may be different accounts: one range each, named when
      // there are several, or when the row is too old to say which login it was.
      const routes = new Map<string, { name: string; full: string; entries: HistoryEntry["claude"][] }>();
      for (const { at, claude } of history) {
        if (!claude || !inHour(at)) continue;
        const url = claude.route?.base_url ?? claude.route?.baseUrl;
        const { auth, account } = claude.route ?? {};
        const name = claude.config_dir === undefined ? "unknown login" : url ? `via ${url.replace(/^https?:\/\//, "")}` : "login";
        const key = claude.config_dir === undefined ? "" : JSON.stringify([url, auth, account]);
        const route = routes.get(key) ?? { name, full: `via ${url} (${[auth, account].filter(Boolean).join(" ")})`, entries: [] };
        route.entries.push(claude);
        routes.set(key, route);
      }
      const parts = [...routes.values()].flatMap(({ name: short, full, entries: es }) => {
        // In full where two would read the same: one gateway, several credentials or accounts.
        const name = [...routes.values()].filter((r) => r.name === short).length > 1 ? full : short;
        const five = es.map((e) => (e!.five_hour ?? e!.fiveHour)?.pct).filter((x): x is number => x != null);
        const week = es.map((e) => e!.weekly?.pct).filter((x): x is number => x != null);
        const read = [five.length && `5h ${span(five)}`, week.length && `weekly ${span(week)}`].filter(Boolean).join(" · ");
        return read ? [routes.size > 1 || name === "unknown login" ? `${name} ${read}` : read] : [];
      });
      if (parts.length) h.readings = `read ${parts.join(", ")}`;
    }
  }
  if (provider === "codex") {
    const rangeOf = (rs: Reading[]) => (rs.length ? { from: rs[0]!.pct, to: rs[rs.length - 1]!.pct } : undefined);
    if (!multi) report.range = rangeOf(readings);
    report.accounts = accounts.map((id) => ({
      id,
      plan: plans.get(id) ?? "?",
      range: multi ? rangeOf(readings.filter((r) => r.account === id)) : report.range,
    }));
  }
  return report;
}

// ------------------------------------------------------------------ rendering

const clock = (t: number) =>
  new Date(t).toLocaleString([], { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
const hhmm = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
const until = (from: number, to: number) =>
  new Date(from).toDateString() === new Date(to).toDateString() ? hhmm(to) : clock(to);
const usd = (n: number) => (n >= 100 ? `$${Math.round(n)}` : `$${n.toFixed(2)}`);
const pts = (n: number) => `+${n >= 10 ? n.toFixed(0) : n.toFixed(1)}%`;
const geminiPercent = (n: number) => Number(n.toFixed(5));
const geminiPts = (n: number) => `+${geminiPercent(n)} pp`;
const geminiSpan = (from: number, to: number) =>
  from === to ? `${geminiPercent(to)}%` : `${geminiPercent(from)}→${geminiPercent(to)}%`;
const tokenCount = (n: number) => `${n.toLocaleString()} tokens`;
const fit = (s: string, w: number) => (s.length > w ? s.slice(0, w - 1) + "…" : s.padEnd(w));

function render(style: Style, r: Report, by: string, timeline: boolean): string[] {
  const codex = r.provider === "codex";
  const gemini = r.provider === "gemini";
  const api = (x: Amount) => x.usd === undefined ? "" : ` · ${usd(x.usd)}`;
  const geminiAmount = (x: Amount) => `${geminiPts(x.points)} · ${tokenCount(x.cost)}${api(x)}`;
  const width = gemini
    ? [...r.groups, ...r.sessions, ...r.hours].reduce((n, x) => Math.max(n, geminiAmount(x).length), 0)
    : codex ? 16 : 6;
  const amount = (x: Amount) => gemini
    ? geminiAmount(x).padStart(width)
    : (codex ? `${pts(x.points)} · ${usd(x.usd!)}` : usd(x.cost)).padStart(width);
  const pctRange = (x: { from: number; to: number }) => `${Math.round(x.from)}→${Math.round(x.to)}%`;
  const accts = r.accounts ?? [];
  const weekly =
    accts.length > 1
      ? `${accts.map((a) => `${codexPlanLabel(a.plan) ?? "?"} ${a.id.slice(0, 8)} weekly ${a.range ? pctRange(a.range) : "?"}`).join(", ")}, ${pts(r.total.points)} attributed`
      : r.range
        ? `weekly ${pctRange(r.range)}, ${pts(r.total.points)} attributed`
        : "no weekly readings in this window";
  const title = codex ? (accts.length === 1 ? `Codex (${codexPlanLabel(accts[0]!.plan) ?? "?"} · ${accts[0]!.id.slice(0, 8)})` : "Codex") : gemini ? "Gemini" : "Claude";
  const headline = codex
    ? `${weekly} · ${usd(r.total.usd!)} at API rates`
    : gemini
      ? `${tokenCount(r.total.cost)}${r.total.usd === undefined ? "" : `${api(r.total)} at API rates`}`
      : `${usd(r.total.cost)} at API rates`;
  const lines = [
    `${style.bold(title)}  ${style.dim(`· since ${clock(r.sinceMs)} (${r.sinceWhy})${r.model ? ` · ${r.model} calls only` : ""} · ${headline} · ${r.total.calls} calls`)}`,
  ];
  if (!r.total.calls) return [...lines, `  ${style.dim("nothing spent in this window")}`];
  if (gemini) {
    for (const g of r.weeklyGroups ?? [])
      lines.push(`  ${style.dim(`${g.name} weekly ${geminiSpan(g.range.from, g.range.to)} · ${geminiPts(g.points)} attributed`)}`);
    if (!r.weeklyGroups?.length) lines.push(`  ${style.dim("no weekly readings in this window")}`);
  }

  lines.push(`  ${style.gray(`by ${by}`)}`);
  for (const g of r.groups)
    lines.push(
      `    ${g.share.toFixed(0).padStart(3)}%  ${amount(g)}  ${fit(g.key, 42)} ${style.dim(`${g.sessions} session${g.sessions === 1 ? "" : "s"}`)}`,
    );

  lines.push(`  ${style.gray("top sessions")}`);
  for (const s of r.sessions) {
    lines.push(
      `    ${amount(s)}  ${clock(s.fromMs)}–${until(s.fromMs, s.toMs)}  ${fit(gemini ? s.model : s.model.replace(/^claude-/, ""), gemini ? 24 : 12)} ${fit(s.project, 30)} ${style.dim(s.caller)}`,
    );
    if (s.prompt) lines.push(`${" ".repeat(codex ? 22 : 12)}${style.dim(`"${s.prompt.slice(0, 110)}${s.prompt.length > 110 ? "…" : ""}"`)}`);
  }

  const metric = (h: Amount) => (codex || (gemini && r.total.points > 0)) ? h.points : h.cost;
  const hours = timeline ? r.hours : [...r.hours].sort((a, b) => metric(b) - metric(a)).slice(0, 5);
  lines.push(`  ${style.gray(timeline ? "by hour" : "steepest hours")}`);
  for (const h of hours)
    lines.push(`    ${clock(h.hourMs)}  ${amount(h)}  ${style.dim(h.readings ?? "")}`);
  return lines;
}

// ------------------------------------------------------------------ main

const HELP = `ccburn — where the Claude, Codex and Gemini subscription usage went

usage: ccburn [--since 6h|2d|1w|DATE] [--by project|model|caller] [--model NAME]
              [--top N] [--timeline] [--claude] [--codex] [--gemini] [--json] [--no-color]

  --since      window start (default: the start of each provider's current
               weekly window, else the last 7 days); a bare DATE is local midnight
  --by         how to group the first table (default: project)
  --model      only calls whose model name contains NAME (e.g. fable): where
               a model-scoped cap like Fable's went, subagent calls included
  --top N      rows per table (default: 8)
  --timeline   every hour, instead of the five steepest
  --claude, --codex, --gemini   select providers (combine any)
  --json       snake_case JSON; numeric timestamps end in _ms
  -V, --version   print the version

Claude spend is priced at Anthropic's API rates from local transcripts: an
estimate of the share, not the subscription's own accounting. Codex spend is in
weekly-window points, from the percentages Codex records next to each turn,
alongside an estimate in USD at OpenAI's standard API rates. Unknown Codex
models use gpt-6.1-sol rates; requests above 272K input tokens use long-context
rates. Plain (.jsonl) and compressed (.jsonl.zst) rollouts are read.
Gemini uses local Antigravity conversation tokens and ccmeter weekly readings
for each model group. Models with published Gemini API rates also show an
estimated USD amount. Other Gemini subscription models show tokens and points.
Only this machine's logs are read.`;

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      since: { type: "string" },
      by: { type: "string", default: "project" },
      model: { type: "string" },
      top: { type: "string", default: "8" },
      timeline: { type: "boolean", default: false },
      claude: { type: "boolean", default: false },
      codex: { type: "boolean", default: false },
      gemini: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      "no-color": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "V", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) return console.log(HELP);
  if (values.version) {
    console.log(`ccburn ${VERSION}`);
    return;
  }
  if (!["project", "model", "caller"].includes(values.by!)) throw new Error(`--by: expected project, model or caller`);
  const top = Math.max(1, Number(values.top) || 8);
  const want = (p: Provider) => (!values.claude && !values.codex && !values.gemini) || values[p];
  // Per call, not per session: a session is labelled by its costliest model,
  // so Fable subagents under an Opus session would otherwise never show.
  const model = values.model?.toLowerCase();
  const ofModel = (s: Spend) => !model || s.model.toLowerCase().includes(model);

  const now = Date.now();
  const explicit = values.since ? parseSince(values.since, now) : null;
  // Read a little more than a week so the window start can be found first.
  // An explicit start gets a week's lead for Codex: the rise a report opens on also
  // covers calls from before it, back to the last rise in the same weekly window.
  const scanFrom = explicit === null ? now - WEEK_MS - 86400e3 : explicit - (want("codex") ? WEEK_MS : 0);
  const sessions = new Map<string, SessionInfo>();
  const [claudeAll, codexData, meterHistory] = await Promise.all([
    want("claude") || want("codex") ? collectClaude(scanFrom, sessions) : Promise.resolve([]),
    want("codex") ? collectCodex(scanFrom, sessions) : Promise.resolve({ spends: [], readings: [], plans: new Map() }),
    readHistory(want("gemini") ? scanFrom - WEEK_MS : scanFrom),
  ]);
  // This login's Claude readings, and those too old to say whose they are: shown as such
  // in the hours, but no reset time is taken from them.
  const login = claudeLogin();
  const history = meterHistory.filter(({ at, claude: c }) =>
    at >= scanFrom && c && (c.config_dir === undefined || (c.config_dir === login.configDir && c.config_base === login.configBase)));

  resolveRepoProjects(sessions);

  // Each provider's weekly window, from its latest reset time.
  // A reset time already past means the newest reading predates the reset:
  // the current window began at that reset (or a whole week after it).
  const windowStart = (resetsAt: number | string | null | undefined) => {
    let t = typeof resetsAt === "string" ? Date.parse(resetsAt) : resetsAt;
    if (!t || !Number.isFinite(t)) return null;
    while (t <= now) t += WEEK_MS;
    return t - WEEK_MS;
  };
  const earliest = (starts: (number | null)[]) =>
    starts.reduce<number | null>((m, s) => (s !== null && (m === null || s < m) ? s : m), null);
  // For Claude, the earliest of the login's and each gateway's: they may be different
  // accounts, and ccburn can't tell which one a call went to.
  const claudeWeeks = new Map(
    history.flatMap((e) => (e.claude?.weekly && e.claude.config_dir !== undefined ? [[JSON.stringify(e.claude.route ?? null), e.claude.weekly] as const] : [])),
  );
  const claudeReset = earliest([...claudeWeeks.values()].map((w) => windowStart(w.resets_at ?? w.resetsAt)));
  const since = (reset: number | null): [number, string] =>
    explicit !== null ? [explicit, `--since ${values.since}`] : reset ? [reset, "weekly window"] : [now - WEEK_MS, "last 7 days"];

  const reports: Report[] = [];
  if (want("claude")) {
    const [from, why] = since(claudeReset);
    const spends = claudeAll.filter((s) => s.provider === "claude" && s.t >= from && ofModel(s));
    reports.push(build("claude", spends, sessions, from, why, values.by!, top, [], history, values.model));
  }
  if (want("codex")) {
    const scanned = [...codexData.spends, ...claudeAll.filter((s) => s.provider === "codex")];
    // Each account's week is its own, so each one's calls are cut at its own start.
    const known = codexAccounts(codexData.readings, codexData.spends);
    const startOf = (a: string) =>
      since(windowStart(codexData.readings.findLast((r) => r.account === a || (known.length < 2 && !r.account))?.resetsAt));
    const starts = new Map(known.map((a) => [a, startOf(a)[0]] as const));
    const accounts = known.filter((a) => [...codexData.readings, ...codexData.spends].some((x) => x.account === a && x.t >= starts.get(a)!));
    // Calls that record no account are cut where the report starts.
    const shown = accounts.length ? accounts : known.length ? known : [""];
    const [from, why] = shown.map(startOf).sort((a, b) => a[0] - b[0])[0]!;
    const inWeek = (x: { t: number; account?: string }) => x.t >= (starts.get(x.account ?? "") ?? from);
    const spends = scanned.filter(inWeek);
    // One meter per account: each account's rises are split over its own calls
    // only. Calls and readings with no account (gateway, old rollouts) are the
    // account's when only one is known; otherwise, even if just one has run this
    // week, they can't be placed on any. Allocate over everything scanned, so a
    // rise that spans the start is shared with the calls before it.
    const meters = accounts.length ? accounts : [""];
    const on = (a: string, x: { account?: string }) => (x.account ?? "") === a || (known.length < 2 && !x.account);
    for (const a of meters)
      allocatePoints(scanned.filter((s) => on(a, s)), codexData.readings.filter((r) => r.t >= scanFrom && on(a, r)));
    // Filter after allocating: points are split across every call in a window.
    const kept = spends.filter(ofModel);
    reports.push(
      build(
        "codex",
        kept,
        sessions,
        from,
        why,
        values.by!,
        top,
        codexData.readings.filter((r) => inWeek(r) && meters.some((a) => on(a, r))),
        history,
        values.model,
        codexData.plans,
        accounts,
      ),
    );
  }
  if (want("gemini")) {
    const weekly = [...geminiWeekly(meterHistory)].map(([name, samples]) => {
      const [from] = since(windowStart(samples.at(-1)?.resetsAt));
      const first = samples.findIndex((sample) => sample.t >= from);
      // Keep the preceding sample so a mid-interval --since still allocates
      // that rise across all its calls, even the ones outside the report.
      return { name, from, samples: first < 0 ? [] : samples.slice(Math.max(0, first - 1)) };
    });
    const [fallback, fallbackWhy] = since(null);
    const geminiSessions = new Map<string, SessionInfo>();
    const all = collectGemini(Math.min(fallback, ...weekly.map((g) => Math.min(g.from, g.samples[0]?.t ?? g.from))), geminiSessions);
    for (const g of weekly) allocatePoints(all.filter((s) => s.geminiGroup === g.name), g.samples, false);
    if (all.length) {
      const starts = new Map(weekly.map((g) => [g.name, g.from]));
      const fromFor = (s: Spend) => starts.get(s.geminiGroup ?? "") ?? fallback;
      const from = all.reduce((earliest, s) => Math.min(earliest, fromFor(s)), Math.min(...weekly.map((g) => g.from)));
      const spends = all.filter((s) => s.t >= fromFor(s) && ofModel(s));
      const report = build("gemini", spends, geminiSessions, from, from === fallback ? fallbackWhy : "weekly window",
        values.by!, top, [], [], values.model);
      report.weeklyGroups = weekly.flatMap(({ name, samples }) => samples.length ? [{
        name,
        range: { from: samples[0]!.pct, to: samples.at(-1)!.pct },
        points: spends.filter((s) => s.geminiGroup === name).reduce((sum, s) => sum + s.points, 0),
      }] : []);
      for (const hour of report.hours) {
        const parts = weekly.flatMap(({ name, from, samples }) => {
          const seen = samples.filter((sample) => sample.t >= Math.max(hour.hourMs, from) && sample.t < hour.hourMs + 3600e3);
          return seen.length ? [`${name} ${geminiSpan(seen[0]!.pct, seen.at(-1)!.pct)}`] : [];
        });
        if (parts.length) hour.readings = `read weekly ${parts.join(" · ")}`;
      }
      reports.push(report);
    }
  }

  if (values.json) {
    const out: Record<string, Report> = {};
    for (const r of reports) out[r.provider] = r;
    return console.log(stringifyJson({ ...out, generatedAt: new Date(now).toISOString() }, 2));
  }
  const style = makeStyle(values["no-color"] ? false : colorEnabled());
  if (reports.length) console.log(reports.map((r) => render(style, r, values.by!, values.timeline!).join("\n")).join("\n\n"));
}

main().catch((e) => {
  console.error(`ccburn: ${(e as Error).message}`);
  process.exit(1);
});
