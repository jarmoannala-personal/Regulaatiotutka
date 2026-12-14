import { strict as assert } from "node:assert";
import { test } from "node:test";
import { parseYearArgs } from "./backfill.js";

test("year arguments: single, lists and ranges, bounded, newest first", () => {
  assert.deepEqual(parseYearArgs(["2019", "2020"], 2000, 2026), [2020, 2019]);
  assert.deepEqual(parseYearArgs(["2024-2026"], 2000, 2026), [2026, 2025, 2024]);
  assert.deepEqual(parseYearArgs(["2026-2024,2019"], 2000, 2026), [2026, 2025, 2024, 2019]);
  assert.deepEqual(parseYearArgs(["1998-2001", "2030", "x"], 2000, 2026), [2001, 2000]);
});
