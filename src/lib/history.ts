// lib/history.ts — the readings ccmeter has taken, one JSON line per run.
//
// Claude Code logs tokens but never the subscription percentages, so without
// this there is no record of how the 5h and weekly windows moved. Every ccmeter
// run appends what it read, which `/pace` and pre-flight checks already do many
// times a day; ccburn lines those readings up against the transcripts.
//
//   $CCMETER_HISTORY, else $XDG_STATE_HOME/ccmeter/history.jsonl
//   (~/.local/state/ccmeter/history.jsonl). CCMETER_NO_HISTORY=1 turns it off.

import { appendFile, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { stringifyJson } from "./json.ts";
import { openDatabase } from "./sqlite.ts";

export interface HistoryWindow {
  pct: number;
  resetsAt?: string | number | null;
  resets_at?: string;
}

export interface HistoryEntry {
  at: number; // epoch ms of the reading
  claude?: {
    // The login it was read with (claudeLogin). Rows from before 2026-12-29 don't say.
    configDir?: string | null;
    configBase?: string;
    config_dir?: string | null;
    config_base?: string;
    route?: { baseUrl: string; base_url?: string; auth: string }; // absent: the Keychain login
    plan?: string;
    fiveHour?: HistoryWindow;
    five_hour?: HistoryWindow;
    weekly?: HistoryWindow;
    scoped?: { label: string; group: string; window: HistoryWindow }[];
    // Extra-usage credits. A running total against a monthly limit, with no
    // reset time on the endpoint; a gateway reading carries only pct.
    credits?: { pct: number; used?: number; limit?: number; currency?: string };
  };
  codex?: {
    capturedAt?: number; // when Codex took the snapshot, not when we read it
    fiveHour?: HistoryWindow;
    weekly?: HistoryWindow;
  };
  // Antigravity (agy): one pair of windows per model group.
  gemini?: {
    capturedAt?: number; // when agy was read; a run may show a cached reading
    captured_at_ms?: number;
    groups?: { name: string; fiveHour?: HistoryWindow; weekly?: HistoryWindow }[];
  };
}

// Plenty for a month of readings every few minutes. Past it, drop what's older
// than KEEP_MS; a weekly window never needs more than the last one.
const MAX_BYTES = 8 * 1024 * 1024;
const KEEP_MS = 35 * 24 * 3600 * 1000;

export function historyPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CCMETER_HISTORY) return env.CCMETER_HISTORY;
  const state = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(state, "ccmeter", "history.jsonl");
}

// A trim takes a fraction of a second; a run that is stopped in the middle holds the lock.
const LOCK_WAIT_MS = 5000;

/**
 * Held by every run that changes the file at `path`, so a row can't be added to a file a
 * trim is about to replace. It is SQLite's lock on an empty database beside the file, as
 * neither bun nor node has flock: the system lets go of it when its holder dies.
 */
function lock(path: string): { close(): void } | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = openDatabase(`${path}.lock`);
    db.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
    db.exec("BEGIN EXCLUSIVE");
    return db;
  } catch {
    db?.close();
    return undefined;
  }
}

/** Drop the rows older than KEEP_MS, under the lock: the new file is complete before it replaces the old one. */
async function trim(path: string): Promise<void> {
  const next = `${path}.trim`;
  const all = await readFile(path);
  const cutoff = Date.now() - KEEP_MS;
  const kept = all.toString("utf8").split("\n").filter((line) => {
    try {
      const row = JSON.parse(line);
      return (row.at_ms ?? row.at) >= cutoff;
    } catch {
      return false;
    }
  });
  try {
    await rm(next, { force: true }); // left by a run that died
    await writeFile(next, kept.map((line) => line + "\n").join(""), { mode: (await stat(path)).mode & 0o777 });
    // Grown all the same, by a run that could not get the lock: leave the trim to the next one.
    if ((await stat(path)).size === all.length) await rename(next, path);
  } finally {
    await rm(next, { force: true });
  }
}

/** Append one reading. Never throws: a meter that can't write history still meters. */
export async function appendHistory(entry: HistoryEntry): Promise<void> {
  if (process.env.CCMETER_NO_HISTORY === "1" || (!entry.claude && !entry.codex && !entry.gemini)) return;
  try {
    const link = historyPath();
    await mkdir(dirname(link), { recursive: true });
    await appendFile(link, ""); // so that it exists
    const path = await realpath(link); // a symlinked history stays one, with one lock
    const held = lock(path);
    try {
      // Without the lock (a stopped run has it, or there can't be one here) the row is still worth adding.
      await appendFile(path, stringifyJson(entry) + "\n");
      if (held && (await stat(path)).size > MAX_BYTES) await trim(path);
    } finally {
      held?.close();
    }
  } catch {
    // read-only home, full disk: skip
  }
}

/** Readings at or after `sinceMs`, oldest first. Empty when there is no history yet. */
export async function readHistory(sinceMs = 0): Promise<HistoryEntry[]> {
  let text: string;
  try {
    text = await readFile(historyPath(), "utf8");
  } catch {
    return [];
  }
  const out: HistoryEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const e = JSON.parse(line) as HistoryEntry & { at_ms?: number };
      const at = e.at_ms ?? e.at;
      if (typeof at === "number" && at >= sinceMs) out.push({ ...e, at });
    } catch {
      // a line cut short by a concurrent write
    }
  }
  return out.sort((a, b) => a.at - b.at);
}
