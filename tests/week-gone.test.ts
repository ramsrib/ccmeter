import { expect, test } from "bun:test";
import { fmtWeekGone } from "../src/lib/format.ts";

const HOUR = 3600_000;
const NOW = Date.parse("2026-12-19T18:00:00Z");

test("how much of a weekly window is gone, from its reset time", () => {
  const left = (hours: number) => fmtWeekGone(NOW + hours * HOUR, NOW);
  expect(left(84)).toBe("50% of week gone");
  expect(left(3)).toBe("98% of week gone");
  expect(left(168)).toBe("0% of week gone");
  expect(fmtWeekGone(new Date(NOW + 84 * HOUR).toISOString(), NOW)).toBe("50% of week gone");
  // A reset read a moment after the window opened can be just over 7 days away.
  expect(fmtWeekGone(NOW + 168 * HOUR + 500, NOW)).toBe("0% of week gone");
});

test("says nothing when the share can't be known", () => {
  for (const at of [null, undefined, "not a date", NOW - 1, NOW, NOW + 200 * HOUR]) expect(fmtWeekGone(at, NOW)).toBe("");
});
