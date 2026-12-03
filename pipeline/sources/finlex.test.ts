import { test } from "node:test";
import assert from "node:assert/strict";
import { pageCursor } from "./finlex.js";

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
