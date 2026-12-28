// lib/dirs.ts — where Claude Code and Codex keep their files, read from the same
// overrides the two CLIs read, so the tools look at the profile they are using.

import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const claudeDir = (): string => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
export const codexDir = (): string => process.env.CODEX_HOME || join(homedir(), ".codex");

/**
 * Which Claude login a reading belongs to; undefined for the default one. Claude Code
 * names a login's Keychain entry by CLAUDE_CONFIG_DIR as written, so two spellings of
 * one directory can be two logins: never resolve it. A relative one also depends on
 * where it starts, kept in front of a "/./" ("/work/a/./profile").
 */
export function claudeProfile(): string | undefined {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  return !dir || isAbsolute(dir) ? dir || undefined : `${process.cwd()}/./${dir}`;
}
