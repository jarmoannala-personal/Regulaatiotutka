/**
 * Static Atom feeds of the dataset: one for everything, one per domain.
 *
 * Built from the dataset already on disk (never from a crawl), so every build
 * path — push, cron, `data_url` republish — produces them. Everything here is
 * pure; `buildFeeds.ts` does the file I/O.
 *
 * Two rules keep a feed reader quiet between builds:
 * - entry ids are `tag:` URIs derived from the event id, so both hosts (idle.fi
 *   and the Pages mirror) and every rebuild emit the same id for the same act;
 * - `updated` is the act's own `dateAnnounced`, never the build time, so a
 *   rebuild re-flags nothing. The feed's own `updated` is its newest entry's.
 *
 * Text follows the app's summary rules: curated prose as-is, an excerpt as a
 * labelled quote of the provision it comes from, and nothing at all when the
 * act has no summary. Nothing is generated.
 */
import type { Domain, RegulationEvent } from "../shared/schema.js";
import {
  DOMAIN_LABELS,
  DOMAINS,
  IMPACT_LABELS,
  INSTRUMENT_LABELS,
  JURISDICTION_LABELS,
} from "../shared/schema.js";

/** The site people actually look at; feed self-links and app links point here. */
export const SITE_URL = "https://auski.idle.fi/Regulaatiotutka/";

/** Newest entries per feed. Readers keep their own history. */
export const FEED_LIMIT = 50;

const TAG_AUTHORITY = "tag:regulaatiotutka.idle.fi,2026";

export interface FeedSpec {
  /** File name under `feeds/`, without extension. */
  slug: string;
  title: string;
  filter: (e: RegulationEvent) => boolean;
}

export function feedSpecs(): FeedSpec[] {
  return [
    {
      slug: "kaikki",
      title: "Regulaatiotutka – kaikki säädökset",
      filter: () => true,
    },
    ...DOMAINS.map(
      (d: Domain): FeedSpec => ({
        slug: d,
        title: `Regulaatiotutka – ${DOMAIN_LABELS[d]}`,
        filter: (e) => e.domain === d,
      }),
    ),
  ];
}

export function escapeXml(text: string): string {
  return (
    text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      // Control characters other than tab/newline/CR are illegal in XML 1.0.
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
  );
}

function rfc3339(isoDate: string): string {
  return `${isoDate}T00:00:00Z`;
}

function fiDate(isoDate: string): string {
  const [y, m, d] = isoDate.split("-");
  return `${Number(d)}.${Number(m)}.${y}`;
}

/** Link into the app with this act selected (same fragment codec keys). */
export function appLink(id: string): string {
  const v = encodeURIComponent(id).replace(/%3A/g, ":").replace(/%2F/g, "/");
  return `${SITE_URL}#id=${v}`;
}

/**
 * The entry body as plain text, or "" when the act has no summary. Mirrors
 * `hasSummary()` in `src/util/format.ts` for current datasets: an act with
 * `summarySource` has one, an act with an empty summary does not, and an older
 * record whose "summary" only echoes the title has none.
 */
export function entryText(e: RegulationEvent): string {
  const summary = e.summary.trim();
  if (summary === "") return "";
  if (e.summarySource === "excerpt") {
    const ref = e.summaryRef ? `, ${e.summaryRef}` : "";
    return `Ote säädöstekstistä${ref}: “${summary}”`;
  }
  if (e.summarySource === "curated") return summary;
  const norm = (t: string) =>
    t.replace(/[…\s]+$/, "").replace(/\s+/g, " ").trim().toLowerCase();
  const title = norm(e.title);
  const s = norm(summary);
  return title.startsWith(s) || s.startsWith(title) ? "" : summary;
}

function metaLine(e: RegulationEvent): string {
  const parts = [
    JURISDICTION_LABELS[e.jurisdiction],
    INSTRUMENT_LABELS[e.instrumentType],
    e.statuteNumber ?? e.celex,
    `annettu ${fiDate(e.dateAnnounced)}`,
    e.dateInForce ? `voimaan ${fiDate(e.dateInForce)}` : undefined,
    `vaikutus: ${IMPACT_LABELS[e.impactTier].toLowerCase()}`,
  ];
  return parts.filter(Boolean).join(" · ");
}

function entry(e: RegulationEvent): string {
  const body = entryText(e);
  const summary = body ? `${body}\n\n${metaLine(e)}` : metaLine(e);
  return [
    "  <entry>",
    `    <id>${escapeXml(`${TAG_AUTHORITY}:${e.id}`)}</id>`,
    `    <title>${escapeXml(e.title)}</title>`,
    `    <updated>${rfc3339(e.dateAnnounced)}</updated>`,
    `    <link rel="alternate" href="${escapeXml(e.sourceUrl)}"/>`,
    `    <link rel="related" href="${escapeXml(appLink(e.id))}"/>`,
    `    <category term="${e.domain}" label="${escapeXml(DOMAIN_LABELS[e.domain])}"/>`,
    `    <category term="${e.jurisdiction}" label="${escapeXml(JURISDICTION_LABELS[e.jurisdiction])}"/>`,
    `    <summary type="text">${escapeXml(summary)}</summary>`,
    "  </entry>",
  ].join("\n");
}

/** Newest first by `dateAnnounced`, ties broken by id so output is stable. */
export function selectEntries(
  events: RegulationEvent[],
  filter: (e: RegulationEvent) => boolean,
  limit = FEED_LIMIT,
): RegulationEvent[] {
  return events
    .filter(filter)
    .sort(
      (a, b) =>
        b.dateAnnounced.localeCompare(a.dateAnnounced) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, limit);
}

export function buildFeed(spec: FeedSpec, events: RegulationEvent[]): string {
  const entries = selectEntries(events, spec.filter);
  const updated = entries[0]
    ? rfc3339(entries[0].dateAnnounced)
    : "2000-01-01T00:00:00Z";
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="fi">',
    `  <id>${TAG_AUTHORITY}:feed:${spec.slug}</id>`,
    `  <title>${escapeXml(spec.title)}</title>`,
    "  <subtitle>Suomen ja EU:n yritysrelevantin lainsäädännön uusimmat säädökset. Lähteet: Finlex (avoin data), EUR-Lex.</subtitle>",
    `  <updated>${updated}</updated>`,
    `  <link rel="self" type="application/atom+xml" href="${SITE_URL}feeds/${spec.slug}.xml"/>`,
    `  <link rel="alternate" type="text/html" href="${SITE_URL}"/>`,
    "  <author><name>Regulaatiotutka</name></author>",
    ...entries.map(entry),
    "</feed>",
    "",
  ].join("\n");
}
