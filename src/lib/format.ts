// lib/format.ts — shared terminal-rendering helpers for the dotfiles CLI tools.
// Color, utilization bars, percent/reset/relative-time formatting. Import from
// any tool under tools/ so output stays consistent across the whole suite.

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
} as const;

type ColorName = keyof typeof ANSI;

/** True unless NO_COLOR is set or stdout isn't a TTY (FORCE_COLOR overrides). */
export function colorEnabled(): boolean {
  if (process.env.FORCE_COLOR != null) return true;
  if (process.env.NO_COLOR != null) return false;
  return Boolean(process.stdout.isTTY);
}

export function makeStyle(enabled: boolean) {
  const wrap = (name: ColorName) => (s: string) =>
    enabled ? `${ANSI[name]}${s}${ANSI.reset}` : s;
  return {
    enabled,
    bold: wrap("bold"),
    dim: wrap("dim"),
    gray: wrap("gray"),
    red: wrap("red"),
    green: wrap("green"),
    yellow: wrap("yellow"),
    cyan: wrap("cyan"),
  };
}
export type Style = ReturnType<typeof makeStyle>;

/** Utilization severity band, used for coloring. */
export function severity(pct: number): "ok" | "warn" | "crit" {
  if (pct >= 90) return "crit";
  if (pct >= 70) return "warn";
  return "ok";
}

export function severityColor(style: Style, pct: number): (s: string) => string {
  switch (severity(pct)) {
    case "crit":
      return style.red;
    case "warn":
      return style.yellow;
    default:
      return style.green;
  }
}

/** Fixed-width utilization bar, e.g. bar(30) => "███░░░░░░░". */
export function bar(pct: number, width = 10): string {
  const clamped = Math.max(0, Math.min(100, pct));
  const filled = Math.round((clamped / 100) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

/** Round a percent to a short label; <1% and near-100% get honest labels. */
export function pct(n: number): string {
  if (n > 0 && n < 1) return "<1%";
  if (n >= 99.5 && n < 100) return "99%";
  return `${Math.round(n)}%`;
}

/** "resets in 3h 12m · 14:59" from an ISO string or epoch-ms number. */
export function fmtReset(
  resetsAt: string | number | null | undefined,
  now = Date.now(),
): string {
  if (resetsAt == null) return "";
  const t = typeof resetsAt === "number" ? resetsAt : Date.parse(resetsAt);
  if (Number.isNaN(t)) return "";
  // Anthropic returns `resets_at` as now + time-remaining, so it lands a few
  // hundred ms either side of the real boundary (06:29:59.79 on one request,
  // 06:30:00.44 on the next). Truncating that to the minute would flip the
  // printed clock between 11:29 PM and 11:30 PM run to run; round instead.
  const clock = new Date(Math.round(t / 60_000) * 60_000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  const delta = t - now;
  if (delta <= 0) return `resetting · ${clock}`;
  return `resets ${humanDelta(delta)} · ${clock}`;
}

const WEEK_MS = 7 * 86_400_000;

/**
 * How much of a weekly window has passed, 0 to 100, from when it resets. Next to the
 * percent used it says whether the window is being spent faster than time passes.
 * Undefined when the reset is unknown, past, or further off than a week.
 */
export function weekGonePct(
  resetsAt: string | number | null | undefined,
  now = Date.now(),
): number | undefined {
  if (resetsAt == null) return undefined;
  const left = (typeof resetsAt === "number" ? resetsAt : Date.parse(resetsAt)) - now;
  // A fresh window can read a moment over 7 days; NaN fails both tests.
  if (!(left > 0 && left <= WEEK_MS + 60_000)) return undefined;
  return Math.max(0, Math.round((1 - left / WEEK_MS) * 100));
}

/** "in 3h 12m" for a forward duration in ms. */
export function humanDelta(ms: number): string {
  const s = Math.round(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `in ${d}d ${h}h`;
  if (h > 0) return `in ${h}h ${m}m`;
  if (m > 0) return `in ${m}m`;
  return "in <1m";
}

/** "3h ago" for a past duration in ms. */
export function humanAgo(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/** Locale currency formatting with a safe fallback. */
export function money(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

/**
 * Codex reports its plan as the ChatGPT backend's id (`chatgpt_plan_type`), e.g.
 * `self_serve_business_prolite`. Show the name Codex's own `/status` gives it
 * (`codex-rs/tui/src/subscription.rs`, openai/codex main, 2026-12-09), which is
 * also OpenAI's: `prolite` launched as Pro 100, and `business` is an Enterprise
 * plan since Team was renamed Business. Temple uses the same table.
 */
const CODEX_PLANS: Record<string, string> = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro 200",
  prolite: "Pro 100",
  promax: "Pro 500",
  team: "Business",
  self_serve_business_usage_based: "Business",
  self_serve_business_prolite: "Business Premium",
  business: "Enterprise",
  enterprise: "Enterprise",
  ent26: "Enterprise",
  hc: "Enterprise",
  hc_consumption: "Enterprise",
  law: "Enterprise",
  finserv: "Enterprise",
  enterprise_cbp_usage_based: "Enterprise",
  enterprise_cbp_automation: "Enterprise (Automation)",
  edu: "Edu",
  education: "Edu",
  edu_plus: "Edu Plus",
  edu_pro: "Edu Pro",
  sci: "Academic Researchers",
  sci_plus: "Academic Researchers Plus",
};

/**
 * An id Codex doesn't list yet reads as title-cased words, without the
 * `self_serve_` billing prefix. Codex's own "unknown" is no plan at all.
 */
export function codexPlanLabel(plan: string | undefined): string | undefined {
  const id = plan?.trim().toLowerCase();
  if (!id || id === "unknown") return undefined;
  if (CODEX_PLANS[id]) return CODEX_PLANS[id];
  return id
    .replace(/^self_serve_/, "")
    .split("_")
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(" ");
}
