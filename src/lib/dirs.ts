// lib/dirs.ts — where Claude Code and Codex keep their files, read from the same
// overrides the two CLIs read, so the tools look at the profile they are using.

import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const claudeDir = (): string => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
export const codexDir = (): string => process.env.CODEX_HOME || join(homedir(), ".codex");

/** The Claude profile a reading belongs to: CLAUDE_CONFIG_DIR as an absolute path, or undefined for ~/.claude. */
export const claudeProfile = (): string | undefined =>
  process.env.CLAUDE_CONFIG_DIR ? resolve(process.env.CLAUDE_CONFIG_DIR) : undefined;
