// lib/dirs.ts — where Claude Code and Codex keep their files, read from the same
// overrides the two CLIs read, so the tools look at the profile they are using.

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const claudeDir = (): string => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
/** Absolute, so it means the same to a `codex` started in another folder. */
export const codexDir = (): string => (process.env.CODEX_HOME ? resolve(process.env.CODEX_HOME) : join(homedir(), ".codex"));

/**
 * Which Claude login a reading is taken with. Claude Code names a login's Keychain
 * entry by CLAUDE_CONFIG_DIR as written, so that is what is kept, unresolved: null
 * when unset, and for a relative one also the folder it starts from.
 */
export function claudeLogin(): { configDir: string | null; configBase?: string } {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  if (!dir) return { configDir: null };
  return isAbsolute(dir) ? { configDir: dir } : { configDir: dir, configBase: process.cwd() };
}
