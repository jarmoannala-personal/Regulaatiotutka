import { test } from "node:test";
import assert from "node:assert/strict";
import { daysBefore, pageCursor, recentStartCursor, recentYears } from "./finlex.js";

// Shape as fast-xml-parser (ignoreAttributes: false) yields it for one
// <akomaNtoso> result of the list endpoint.
const node = (work: unknown[], expr: unknown[] = []) => ({
  act: {
    meta: {
      identification: {
        FRBRWork: { FRBRuri: { "@_value": "/akn/fi/act/statute/2026/661" }, FRBRdate: work },
        FRBRExpression: {
          FRBRuri: { "@_value": "/akn/fi/act/statute/2026/661/fin@" },
          FRBRdate: expr,
        },
      },
    },
  },
});

test("pageCursor: expression URI + work dateIssued", () => {
  assert.deepEqual(
    pageCursor(node([
      { "@_date": "2025-03-20", "@_name": "dateIssued" },
      { "@_date": "2026-07-03", "@_name": "datePublished" },
    ])),
    { lastSeen: "/akn/fi/act/statute/2026/661/fin@", lastSeenDateIssued: "2025-03-20" },
  );
});

test("pageCursor: falls back to the expression's dateIssued", () => {
  assert.equal(
    pageCursor(node([], [{ "@_date": "2026-09-10", "@_name": "dateIssued" }]))
      ?.lastSeenDateIssued,
    "2026-09-10",
  );
});

test("pageCursor: null without a date or a node", () => {
  assert.equal(pageCursor(node([{ "@_date": "2026-07-03", "@_name": "datePublished" }])), null);
  assert.equal(pageCursor(undefined), null);
});

test("recentStartCursor starts the year the day before the window opens", () => {
  assert.deepEqual(recentStartCursor(2026, "2026-10-24"), {
    lastSeen: "/akn/fi/act/statute/2026/1/fin@",
    lastSeenDateIssued: "2026-10-23",
  });
  // A window opening on 1 January still needs the day before, in the old year.
  assert.equal(recentStartCursor(2026, "2026-01-01")?.lastSeenDateIssued, "2025-12-31");
});

test("recentStartCursor crawls a year that begins inside the window from its start", () => {
  assert.equal(recentStartCursor(2027, "2026-12-01"), null);
});

test("recentYears spans the turn of the year, newest first", () => {
  const today = new Date("2027-01-10T08:00:00Z");
  const since = daysBefore(today, 45);
  assert.equal(since, "2026-11-26");
  assert.deepEqual(recentYears(today, since), [2027, 2026]);
  assert.deepEqual(recentYears(new Date("2026-12-08T09:00:00Z"), "2026-10-24"), [2026]);
});
