// lib/sqlite.ts — the runtime's own SQLite, bun's or node's.

import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";

const require = createRequire(import.meta.url);

/** Open the database at `path` for reading and writing, creating it if needed. */
export function openDatabase(path: string): DatabaseSync {
  if (process.versions.bun) return new (require("bun:sqlite").Database)(path, { readwrite: true, create: true });
  // Node 22 warns on stderr that its SQLite is experimental.
  const { emitWarning } = process;
  process.emitWarning = () => {};
  try {
    return new (require("node:sqlite").DatabaseSync)(path);
  } finally {
    process.emitWarning = emitWarning;
  }
}
