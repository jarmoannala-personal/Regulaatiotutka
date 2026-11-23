import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { RegulationEvent } from "../shared/schema.js";
import {
  appLink,
  buildFeed,
  entryText,
  escapeXml,
  feedSpecs,
  selectEntries,
} from "./feeds.js";

function event(over: Partial<RegulationEvent>): RegulationEvent {
  return {
    id: "fi:1/2020",
    title: "Laki jostakin",
    jurisdiction: "FI",
    domain: "corporate_governance",
    impactTier: "low",
    dateAnnounced: "2020-01-01",
    dateInForce: null,
    sourceUrl: "https://www.finlex.fi/fi/lainsaadanto/2020/1",
    summary: "",
    instrumentType: "act",
    domainConfidence: "keyword",
    ...over,
  };
}

test("escapeXml escapes markup and drops illegal control characters", () => {
  assert.equal(escapeXml(`a < b & "c" >\u0001`), "a &lt; b &amp; &quot;c&quot; &gt;");
});

test("entryText: curated prose as-is, excerpt as a labelled quote, none as empty", () => {
  assert.equal(
    entryText(event({ summary: "Uusi sääntö.", summarySource: "curated" })),
    "Uusi sääntö.",
  );
  assert.equal(
    entryText(
      event({
        summary: "Tätä lakia sovelletaan.",
        summarySource: "excerpt",
        summaryRef: "1 § Soveltamisala",
      }),
    ),
    "Ote säädöstekstistä, 1 § Soveltamisala: “Tätä lakia sovelletaan.”",
  );
  assert.equal(entryText(event({ summary: "" })), "");
  // An old dataset whose "summary" only echoes the title has none.
  assert.equal(
    entryText(event({ title: "Laki jostakin", summary: "Laki jostakin…" })),
    "",
  );
});

test("selectEntries is newest first, stable on ties, and limited", () => {
  const events = [
    event({ id: "fi:b", dateAnnounced: "2024-05-01" }),
    event({ id: "fi:a", dateAnnounced: "2024-05-01" }),
    event({ id: "fi:old", dateAnnounced: "2001-01-01" }),
    event({ id: "fi:new", dateAnnounced: "2026-01-01" }),
  ];
  assert.deepEqual(
    selectEntries(events, () => true, 3).map((e) => e.id),
    ["fi:new", "fi:a", "fi:b"],
  );
});

test("a feed is stable across builds: ids and dates come from the data", () => {
  const events = [
    event({ id: "fi:624/2006", dateAnnounced: "2006-07-21", title: "A & B" }),
  ];
  const spec = feedSpecs()[0];
  const xml = buildFeed(spec, events);
  assert.equal(xml, buildFeed(spec, events));
  assert.match(xml, /<id>tag:regulaatiotutka\.idle\.fi,2026:fi:624\/2006<\/id>/);
  assert.match(xml, /<updated>2006-07-21T00:00:00Z<\/updated>/);
  assert.match(xml, /<title>A &amp; B<\/title>/);
  assert.doesNotMatch(xml, new RegExp(new Date().toISOString().slice(0, 10)));
});

test("domain feeds only carry their domain", () => {
  const tax = feedSpecs().find((s) => s.slug === "tax_duties")!;
  const xml = buildFeed(tax, [
    event({ id: "fi:1/2025", domain: "tax_duties" }),
    event({ id: "fi:2/2025", domain: "competition" }),
  ]);
  assert.match(xml, /fi:1\/2025/);
  assert.doesNotMatch(xml, /fi:2\/2025/);
});

test("appLink keeps ids readable in the fragment", () => {
  assert.equal(
    appLink("fi:1390/2025"),
    "https://auski.idle.fi/Regulaatiotutka/#id=fi:1390/2025",
  );
});
