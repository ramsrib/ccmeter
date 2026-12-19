import { expect, test } from "bun:test";
import { weekGonePct } from "../src/lib/format.ts";

const HOUR = 3600_000;
const NOW = Date.parse("2026-12-19T18:00:00Z");

test("how much of a weekly window has passed, from its reset time", () => {
  const left = (hours: number) => weekGonePct(NOW + hours * HOUR, NOW);
  expect(left(84)).toBe(50);
  expect(left(3)).toBe(98);
  expect(left(168)).toBe(0);
  expect(weekGonePct(new Date(NOW + 84 * HOUR).toISOString(), NOW)).toBe(50);
  // A reset read a moment after the window opened can be just over 7 days away.
  expect(weekGonePct(NOW + 168 * HOUR + 500, NOW)).toBe(0);
});

test("undefined, so left out of the JSON, when it can't be known", () => {
  for (const at of [null, undefined, "not a date", NOW - 1, NOW, NOW + 200 * HOUR]) expect(weekGonePct(at, NOW)).toBeUndefined();
});
