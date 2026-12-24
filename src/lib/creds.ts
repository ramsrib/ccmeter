// lib/creds.ts — locate local AI-tool credentials. Shared across dotfiles CLI
// tools so the "where does the token live" logic is written once.
//
//   Claude Code : macOS Keychain ("Claude Code-credentials"), else
//                 ~/.claude/.credentials.json  (Linux keeps it in the file).
//   Codex       : ~/.codex/auth.json           (access token + JWT id_token).
//   Antigravity : macOS Keychain, service "gemini", account "antigravity", as
//   (agy)         go-keyring stores it: "go-keyring-base64:" + base64 JSON
//                 {auth_method, token: {access_token, expiry, refresh_token, ...}}.
//                 Falls back to ~/.gemini/antigravity-cli/antigravity-oauth-token
//                 (plain JSON). AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true uses only the file.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Run a command for its stdout, or null if it fails. execFile (not exec) — the
 * arguments are keychain service/account names, which must never reach a shell.
 * A non-zero exit is an expected outcome here (no such item, no `security`
 * binary on Linux), not an error worth throwing over.
 */
async function stdoutOf(cmd: string, args: string[]): Promise<string | null> {
  try {
    // dump-keychain can exceed node's 1MB default buffer on a full keychain.
    const { stdout } = await run(cmd, args, { maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } catch {
    return null;
  }
}

// Prints "<error> <state>"; bit 0 of the state is "unlocked". Asking never prompts.
const KEYCHAIN_STATE_JS =
  'ObjC.import("Security"); var k = Ref(), s = Ref(); $.SecKeychainCopyDefault(k); $.SecKeychainGetStatus(k[0], s) + " " + s[0]';

let keychainShut: Promise<boolean> | undefined;

/**
 * Whether reading the login Keychain would put a password dialog on this Mac's
 * screen with nobody asking: it is locked, and this run is a background one
 * (launchd, an agent). `security`, Claude Code and agy would each wait behind
 * that dialog forever; one crash of securityd left a scheduled ccmeter hanging
 * every hour (2026-12-23). Then the sign-in files are all there is.
 * At a terminal the dialog is the way in, and over ssh the read fails by itself.
 */
export function keychainWouldPrompt(): Promise<boolean> {
  return (keychainShut ??= (async () => {
    if (process.platform !== "darwin" || process.stdin.isTTY || process.env.SSH_CONNECTION) return false;
    const out = await stdoutOf("osascript", ["-l", "JavaScript", "-e", KEYCHAIN_STATE_JS]);
    const m = out?.trim().match(/^0 (\d+)$/);
    return !!m && (Number(m[1]) & 1) === 0;
  })());
}

const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
const CLAUDE_CREDS_FILE = join(homedir(), ".claude", ".credentials.json");
const CODEX_AUTH_FILE = join(homedir(), ".codex", "auth.json");

export interface ClaudeCreds {
  token: string;
  expiresAt?: number; // epoch ms
  subscriptionType?: string;
  source: "keychain" | "file";
}

/**
 * The Claude Code OAuth access token. Prefers the Keychain (the CLI refreshes
 * it in place there, so it's the freshest copy) and falls back to the on-disk
 * credentials file. Returns null if neither yields a token.
 */
/**
 * Every generic-password item whose service is the Claude Code credentials
 * service or a suffixed variant of it ("Claude Code-credentials-3f232086").
 *
 * The service name alone does NOT identify the live entry: Claude Code leaves
 * token-less stubs behind (an `acct=unknown` item, and one per service variant)
 * whose `accessToken` is the empty string. `find-generic-password -s <svc>`
 * returns only the *first* match, so looking up by service can hand back a stub
 * and make a perfectly good login look like a logged-out one. Enumerate instead,
 * then fetch each candidate by (service, account) and keep the ones with tokens.
 */
async function claudeKeychainItems(): Promise<{ service: string; account: string }[]> {
  const dump = await stdoutOf("security", ["dump-keychain"]);
  if (dump === null) return [];

  const items: { service: string; account: string }[] = [];
  // dump-keychain prints one attribute block per item, each starting with `keychain: "…"`.
  for (const block of dump.split(/^keychain: /m)) {
    const service = block.match(/"svce"<blob>="([^"]*)"/)?.[1];
    if (!service?.startsWith(CLAUDE_KEYCHAIN_SERVICE)) continue;
    items.push({ service, account: block.match(/"acct"<blob>="([^"]*)"/)?.[1] ?? "" });
  }
  return items;
}

export async function loadClaudeCreds(): Promise<ClaudeCreds | null> {
  // 1. macOS Keychain — freshest. `security` is absent on Linux → falls through.
  try {
    const shut = await keychainWouldPrompt();
    const items = shut ? [] : await claudeKeychainItems();
    // No enumeration (non-macOS, or dump-keychain refused)? Still try the plain
    // service lookup, which is correct whenever there's only one item.
    if (items.length === 0 && !shut) items.push({ service: CLAUDE_KEYCHAIN_SERVICE, account: "" });

    const found: ClaudeCreds[] = [];
    for (const { service, account } of items) {
      const out = await stdoutOf("security", [
        "find-generic-password",
        "-s",
        service,
        ...(account ? ["-a", account] : []),
        "-w",
      ]);
      if (out === null) continue;
      try {
        const oauth = JSON.parse(out).claudeAiOauth;
        if (!oauth?.accessToken) continue; // stub entry — empty token
        found.push({
          token: oauth.accessToken,
          expiresAt: oauth.expiresAt,
          subscriptionType: oauth.subscriptionType,
          source: "keychain",
        });
      } catch {
        // malformed item — ignore, another may be good.
      }
    }

    // Several real tokens shouldn't happen, but if it does the freshest wins.
    if (found.length > 0) {
      return found.sort((a, b) => (b.expiresAt ?? 0) - (a.expiresAt ?? 0))[0]!;
    }
  } catch {
    // no `security` binary / malformed entry — try the file.
  }

  // 2. ~/.claude/.credentials.json (the canonical store on Linux).
  try {
    const oauth = JSON.parse(await readFile(CLAUDE_CREDS_FILE, "utf8")).claudeAiOauth;
    if (oauth?.accessToken) {
      return {
        token: oauth.accessToken,
        expiresAt: oauth.expiresAt,
        subscriptionType: oauth.subscriptionType,
        source: "file",
      };
    }
  } catch {
    // unreadable / malformed
  }

  return null;
}

const ANTHROPIC_DEFAULT_BASE = "https://api.anthropic.com";

/**
 * Where Claude Code in this environment sends its requests, and with what, read
 * from the same variables Claude Code reads. An agent's Bash tool inherits them,
 * so ccmeter run inside a gateway-routed session (ANTHROPIC_BASE_URL pointing at
 * a proxy) meters that route instead of whatever `claude login` left in the
 * Keychain, which may be a different account entirely.
 *
 *   ANTHROPIC_AUTH_TOKEN     `Authorization: Bearer`, the gateway variable
 *   ANTHROPIC_API_KEY        `x-api-key`; with the token set too, both are sent
 *   CLAUDE_CODE_OAUTH_TOKEN  a subscription token (`claude setup-token`), used
 *                            only when neither of the above is set
 *
 * With none of them set the credential is the Keychain login, and the route is
 * null unless ANTHROPIC_BASE_URL still points somewhere other than Anthropic.
 */
export interface ClaudeRoute {
  baseUrl: string; // origin + path prefix, no trailing slash
  isDefaultBase: boolean;
  authToken?: string;
  apiKey?: string;
  oauthToken?: string;
}

export function claudeRouteFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ClaudeRoute | { error: string } | null {
  const raw = env.ANTHROPIC_BASE_URL?.trim() || ANTHROPIC_DEFAULT_BASE;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: `ANTHROPIC_BASE_URL is not a URL: ${raw}` };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    return { error: `ANTHROPIC_BASE_URL is not an http(s) URL: ${raw}` };
  // URL lowercases the host and drops a default port, so every spelling of
  // api.anthropic.com compares equal.
  const baseUrl = (url.origin + url.pathname).replace(/\/+$/, "");
  const route: ClaudeRoute = {
    baseUrl,
    isDefaultBase: baseUrl === ANTHROPIC_DEFAULT_BASE,
    authToken: env.ANTHROPIC_AUTH_TOKEN || undefined,
    apiKey: env.ANTHROPIC_API_KEY || undefined,
  };
  if (!route.authToken && !route.apiKey) route.oauthToken = env.CLAUDE_CODE_OAUTH_TOKEN || undefined;
  if (route.isDefaultBase && !route.authToken && !route.apiKey && !route.oauthToken) return null;
  return route;
}

/** Which credential a route carries, for display and --json. */
export function routeAuth(route: ClaudeRoute): string {
  if (route.authToken && route.apiKey) return "bearer_and_api_key";
  if (route.authToken) return "bearer";
  if (route.apiKey) return "api_key";
  return route.oauthToken ? "oauth" : "login";
}

export interface CodexCreds {
  accessToken: string;
  accountId?: string;
  planType?: string;
}

/** Decode a JWT payload (no verification — we only read our own claims). */
function decodeJwt(token: string): any {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * Codex credentials from ~/.codex/auth.json, enriched with account id and plan
 * type pulled from the id_token's OpenAI auth claim. Null if not logged in.
 */
export async function loadCodexCreds(): Promise<CodexCreds | null> {
  try {
    const auth = JSON.parse(await readFile(CODEX_AUTH_FILE, "utf8"));
    const accessToken = auth?.tokens?.access_token;
    if (!accessToken) return null;
    const claims = auth?.tokens?.id_token ? decodeJwt(auth.tokens.id_token) : null;
    const oa = claims?.["https://api.openai.com/auth"];
    return {
      accessToken,
      accountId: oa?.chatgpt_account_id,
      planType: oa?.chatgpt_plan_type,
    };
  } catch {
    return null;
  }
}

export interface AgyToken {
  accessToken: string;
  expiresAt?: number; // epoch ms
}

const AGY_KEYCHAIN_SERVICE = "gemini";
const AGY_KEYCHAIN_ACCOUNT = "antigravity";
const GO_KEYRING_PREFIX = "go-keyring-base64:";
const AGY_TOKEN_FILE = join(homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token");

function parseAgyToken(raw: string): AgyToken | null {
  try {
    const t = JSON.parse(raw)?.token;
    if (typeof t?.access_token !== "string" || !t.access_token) return null;
    const exp = typeof t.expiry === "string" ? Date.parse(t.expiry) : NaN;
    return { accessToken: t.access_token, expiresAt: Number.isFinite(exp) ? exp : undefined };
  } catch {
    return null;
  }
}

/**
 * The Antigravity CLI's OAuth access token. Try the macOS Keychain first
 * unless agy is configured to use only the file. agy refreshes it when it runs.
 */
export async function loadAgyToken(): Promise<AgyToken | null> {
  if (process.platform === "darwin" && process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "true" && !(await keychainWouldPrompt())) {
    const out = await stdoutOf("security", ["find-generic-password", "-s", AGY_KEYCHAIN_SERVICE, "-a", AGY_KEYCHAIN_ACCOUNT, "-w"]);
    const raw = out?.trim() ?? "";
    if (raw) {
      const json = raw.startsWith(GO_KEYRING_PREFIX)
        ? Buffer.from(raw.slice(GO_KEYRING_PREFIX.length), "base64").toString("utf8")
        : raw;
      const token = parseAgyToken(json);
      if (token) return token;
    }
  }

  try {
    return parseAgyToken(await readFile(AGY_TOKEN_FILE, "utf8"));
  } catch {
    return null;
  }
}
