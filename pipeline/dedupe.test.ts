import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { RegulationEvent } from "../shared/schema.js";
import { mergeArchive } from "./dedupe.js";

const ev = (o: Partial<RegulationEvent> & { id: string }) => o as RegulationEvent;

test("a live record wins on what it carries, the archive fills the gaps", () => {
  const archived = ev({
    id: "fi:1/2026", title: "Old title", dateInForce: "2026-02-01", eli: "http://data.finlex.fi/eli/sd/2026/1",
    summary: "1 § Lain tarkoitus …", summarySource: "excerpt", summaryRef: "1 §",
  });
  const live = ev({ id: "fi:1/2026", title: "New title", summary: "" });
  const [out] = mergeArchive([live], [archived]);
  assert.equal(out.title, "New title");
  assert.equal(out.dateInForce, "2026-02-01");
  assert.equal(out.eli, "http://data.finlex.fi/eli/sd/2026/1");
  assert.equal(out.summary, "1 § Lain tarkoitus …");
  assert.equal(out.summarySource, "excerpt");
  assert.equal(out.summaryRef, "1 §");
});

test("a live summary keeps its own provenance, never the archive's", () => {
  const archived = ev({ id: "fi:2/2026", summary: "old", summarySource: "excerpt", summaryRef: "2 §" });
  const live = ev({ id: "fi:2/2026", summary: "new", summarySource: "excerpt" });
  const [out] = mergeArchive([live], [archived]);
  assert.equal(out.summary, "new");
  assert.equal(out.summaryRef, undefined);
});

test("archive-only acts are kept, after the live ones, without duplicates", () => {
  const out = mergeArchive(
    [ev({ id: "a" }), ev({ id: "a" })],
    [ev({ id: "b" }), ev({ id: "a" })],
  );
  assert.deepEqual(out.map((e) => e.id), ["a", "b"]);
});
