import { strict as assert } from "node:assert";
import { test } from "node:test";
import { pagesForDays, parseCrawlYears, planSync } from "./syncPlan.js";

const today = new Date("2026-12-14T08:00:00Z");
const base = { today, marginDays: 60, maxDeltaDays: 150, fullRecentDays: 45 };

test("delta by default: since the archive, minus the margin", () => {
  const plan = planSync({ ...base, archiveGeneratedAt: "2026-12-13T09:47:16.367Z" });
  assert.equal(plan.mode, "delta");
  assert.equal(plan.since, "2026-10-14");
});

test("SYNC=full runs full and fetches the usual recent window", () => {
  const plan = planSync({ ...base, requested: "full", archiveGeneratedAt: "2026-12-13T09:47:16Z" });
  assert.equal(plan.mode, "full");
  assert.equal(plan.since, "2026-10-30");
});

test("no archive, or an unreadable one, never yields a delta", () => {
  assert.equal(planSync({ ...base, archiveGeneratedAt: null }).mode, "full");
  assert.equal(planSync({ ...base, archiveGeneratedAt: "not a date" }).mode, "full");
  assert.equal(planSync({ ...base, requested: "delta", archiveGeneratedAt: null }).mode, "full");
});

test("an archive too old for a delta runs full", () => {
  assert.equal(planSync({ ...base, archiveGeneratedAt: "2026-10-01T00:00:00Z" }).mode, "delta");
  assert.equal(planSync({ ...base, archiveGeneratedAt: "2026-06-01T00:00:00Z" }).mode, "full");
});

test("an archive dated in the future is treated as today", () => {
  const plan = planSync({ ...base, archiveGeneratedAt: "2027-03-01T00:00:00Z" });
  assert.equal(plan.mode, "delta");
  assert.equal(plan.since, "2026-10-15");
});

test("an unknown SYNC value falls back to full, not silently to delta", () => {
  assert.equal(planSync({ ...base, requested: "fulll", archiveGeneratedAt: "2026-12-13T00:00:00Z" }).mode, "full");
});

test("CRAWL_YEARS always means a full run, even with SYNC=delta", () => {
  const plan = planSync({ ...base, requested: "delta", crawlYears: [2022], archiveGeneratedAt: "2026-12-13T00:00:00Z" });
  assert.equal(plan.mode, "full");
});

test("a seed-fallback archive is no base for a delta", () => {
  const plan = planSync({ ...base, archiveOrigin: "seed-fallback", archiveGeneratedAt: "2026-12-13T00:00:00Z" });
  assert.equal(plan.mode, "full");
});

test("the page cap grows with the window", () => {
  assert.ok(pagesForDays(61) >= 61 * 0.8 * 1.5);
  assert.ok(pagesForDays(150) > pagesForDays(61));
  assert.equal(pagesForDays(0), pagesForDays(1));
});

test("CRAWL_YEARS parses, bounds and orders years newest first", () => {
  assert.deepEqual(parseCrawlYears("2022", 2000, 2026), [2022]);
  assert.deepEqual(parseCrawlYears("2021, 2023 2021", 2000, 2026), [2023, 2021]);
  assert.equal(parseCrawlYears("1999,2030,abc", 2000, 2026), null);
  assert.equal(parseCrawlYears("", 2000, 2026), null);
  assert.equal(parseCrawlYears(undefined, 2000, 2026), null);
});
