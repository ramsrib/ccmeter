// lib/history.ts — the readings ccmeter has taken, one JSON line per run.
//
// Claude Code logs tokens but never the subscription percentages, so without
// this there is no record of how the 5h and weekly windows moved. Every ccmeter
// run appends what it read, which `/pace` and pre-flight checks already do many
// times a day; ccburn lines those readings up against the transcripts.
//
//   $CCMETER_HISTORY, else $XDG_STATE_HOME/ccmeter/history.jsonl
//   (~/.local/state/ccmeter/history.jsonl). CCMETER_NO_HISTORY=1 turns it off.

import { mkdir, open, readFile, realpath, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { stringifyJson } from "./json.ts";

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

/**
 * Add rows to the file at `path`, without a lock: a run never waits for another one.
 * If a trim replaced the file meanwhile, it may have missed the rows, so they are
 * added again; a row that is there twice reads the same as once.
 */
async function append(path: string, rows: string | Uint8Array): Promise<void> {
  for (let tries = 0; tries < 10; tries++) {
    const file = await open(path, "a");
    try {
      await file.appendFile(rows);
      if ((await file.stat()).ino === (await stat(path)).ino) return;
    } finally {
      await file.close();
    }
  }
}

async function readFrom(file: FileHandle, start: number): Promise<Buffer> {
  const buf = Buffer.alloc((await file.stat()).size - start);
  let n = 0;
  while (n < buf.length) {
    const { bytesRead } = await file.read(buf, n, buf.length - n, start + n);
    if (!bytesRead) break;
    n += bytesRead;
  }
  return buf.subarray(0, n);
}

const STALE_TRIM_MS = 10 * 60_000;

/**
 * Drop the rows older than KEEP_MS. The new file is written beside the old one, which
 * also keeps other runs from trimming, and renamed over it in one step. Rows added to
 * the old file until then are carried over; later ones notice (see append).
 */
async function trim(link: string): Promise<void> {
  const path = await realpath(link); // a symlinked history stays one
  const next = `${path}.trim`;
  let out: FileHandle;
  try {
    out = await open(next, "wx", (await stat(path)).mode & 0o777);
  } catch {
    // Another run is at it, or died at it: then the next run can.
    if (Date.now() - (await stat(next)).mtimeMs > STALE_TRIM_MS) await rm(next, { force: true });
    return;
  }
  let mine = true;
  try {
    const old = await open(path, "r");
    try {
      const all = await readFrom(old, 0);
      if (all.length <= MAX_BYTES) return; // trimmed by another run just before
      const end = all.lastIndexOf(10) + 1;
      const cutoff = Date.now() - KEEP_MS;
      const kept = all.toString("utf8", 0, end).split("\n").filter((line) => {
        try {
          const row = JSON.parse(line);
          return (row.at_ms ?? row.at) >= cutoff;
        } catch {
          return false;
        }
      });
      await out.writeFile(kept.map((line) => line + "\n").join(""));
      mine = (await out.stat()).ino === (await stat(next)).ino; // not cleared as stale meanwhile
      if (!mine) return;
      await rename(next, path);
      mine = false;
      const late = await readFrom(old, end);
      if (late.length) await append(path, late);
    } finally {
      await old.close();
    }
  } finally {
    await out.close();
    if (mine) await rm(next, { force: true });
  }
}

/** Append one reading. Never throws: a meter that can't write history still meters. */
export async function appendHistory(entry: HistoryEntry): Promise<void> {
  if (process.env.CCMETER_NO_HISTORY === "1" || (!entry.claude && !entry.codex && !entry.gemini)) return;
  const path = historyPath();
  try {
    await mkdir(dirname(path), { recursive: true });
    await append(path, stringifyJson(entry) + "\n");
    if ((await stat(path)).size > MAX_BYTES) await trim(path);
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
