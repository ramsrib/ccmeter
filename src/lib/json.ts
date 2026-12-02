// Convert schema keys at the JSON boundary. These records have no data-keyed maps.
const timeKeys: Record<string, string> = { at: "at_ms", capturedAt: "captured_at_ms" };

function resetIso(value: string | number | null | undefined): string | undefined {
  return typeof value === "number" ? new Date(value).toISOString() : value ?? undefined;
}

export function stringifyJson(value: unknown, space?: number): string {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).map(([key, value]) => [
      timeKeys[key] ?? key.replace(/[A-Z]/g, (letter) => "_" + letter.toLowerCase()),
      key === "resetsAt" ? resetIso(value as string | number | null | undefined) : value,
    ]));
  }, space);
}
