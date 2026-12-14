import { XMLParser } from "fast-xml-parser";
import type { RegulationEvent } from "../../shared/schema.js";
import {
  FINLEX_AMENDMENT_BUDGET_MS,
  FINLEX_AMENDMENT_MAX_PAGES_PER_YEAR,
  FINLEX_AMENDMENT_YEARS,
  FINLEX_BACKFILL_YEARS,
  FINLEX_BASE,
  FINLEX_BUDGET_MS,
  FINLEX_MAX_BACKOFF_MS,
  FINLEX_MAX_PAGES_PER_YEAR,
  FINLEX_MAX_RETRIES,
  FINLEX_PAGE_LIMIT,
  FINLEX_SPACING_MS,
  FROM_YEAR,
  KEEP_FROM_YEAR,
  SOURCE_TIMEOUT_MS,
  TO_YEAR,
  USER_AGENT,
  FINLEX_RECENT_BUDGET_MS,
} from "../config.js";
import { crawlYears } from "../crawlYears.js";
import { pagesForDays } from "../syncPlan.js";
import { normalizeFinlex, type FinlexItem } from "../normalize/toEvent.js";

/** Ajantasainen text. New statutes only — amendments are folded into the
 *  consolidated act and never appear here as their own document. */
const CONSOLIDATED_URL = `${FINLEX_BASE}/akn/fi/act/statute-consolidated`;
/** Säädöskokoelma: statutes as published, which is where amending acts
 *  ("Laki X:n muuttamisesta") live. */
const STATUTE_URL = `${FINLEX_BASE}/akn/fi/act/statute`;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
});

/**
 * Second parser, order-preserving, used only to lift excerpt text.
 *
 * The default parse groups children by tag name, which destroys the order of
 * mixed content: an inline `<ref>` citation is hoisted out of the sentence it
 * sits in ("passilain1 momentissa säädetään" instead of "passilain (671/2006)
 * 1 momentissa säädetään"). Statute prose is only quotable if its word order
 * survives, so excerpts are read from this parse and everything else from the
 * cheaper one above.
 */
const orderedParser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: true,
  removeNSPrefix: true,
  trimValues: false,
});

/** A node of the order-preserving parse: `{ tag: children[] }` or `{ "#text" }`. */
type OrderedNode = Record<string, unknown>;

const tagOf = (n: OrderedNode): string =>
  Object.keys(n).find((k) => k !== ":@") ?? "";

const childrenOf = (n: OrderedNode, tag = tagOf(n)): OrderedNode[] =>
  (Array.isArray(n[tag]) ? n[tag] : []) as OrderedNode[];

const clean = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Concatenate the text leaves of an ordered subtree in document order. */
function orderedText(
  nodes: OrderedNode[],
  out: string[] = [],
  depth = 0,
): string {
  if (depth > 30) return out.join("");
  for (const n of nodes) {
    const tag = tagOf(n);
    if (tag === "#text") {
      out.push(String(n["#text"]));
      continue;
    }
    orderedText(childrenOf(n, tag), out, depth + 1);
    // Block-level siblings carry no whitespace of their own.
    if (tag === "p" || tag === "subsection" || tag === "paragraph") {
      out.push(" ");
    }
  }
  return out.join("");
}

/** Every descendant element of an ordered subtree, in document order. */
function* descend(
  nodes: OrderedNode[],
  depth = 0,
): Generator<[string, OrderedNode]> {
  if (depth > 25) return;
  for (const n of nodes) {
    const tag = tagOf(n);
    if (!tag || tag === "#text" || !Array.isArray(n[tag])) continue;
    yield [tag, n];
    yield* descend(childrenOf(n, tag), depth + 1);
  }
}

/** A verbatim quote of one provision of a statute — never generated text. */
export interface StatuteExcerpt {
  /** The provision's own words, whitespace-normalized, otherwise unedited. */
  text: string;
  /** Which provision it is, e.g. "1 § Lain tarkoitus". */
  ref: string;
}

/** Sections that describe the act's own lifecycle, not what it regulates. */
const EXCERPT_SKIP = /voimaantulo|siirtymä|kumoa|muutoksenhaku/i;
/** Headings that state what the act is for — the closest thing to a summary. */
const EXCERPT_PREFER = /tarkoitus|soveltamisala|soveltaminen|tavoite|kohde/i;
/** Below this a "section" is a stub or a cross-reference, not a description. */
const EXCERPT_MIN_CHARS = 40;
/** How deep into an act to look before giving up on a usable opening. */
const EXCERPT_SCAN = 8;

interface RawSection {
  num: string;
  heading: string;
  text: string;
}

/**
 * Choose the provision that best describes the act: a purpose/scope section
 * within the first {@link EXCERPT_SCAN}, else the first substantive one.
 * Commencement and repeal sections are skipped — they say when the act starts,
 * not what it does.
 */
export function pickExcerpt(sections: RawSection[]): StatuteExcerpt | undefined {
  const usable = sections
    .slice(0, EXCERPT_SCAN)
    .filter(
      (s) =>
        s.text.length >= EXCERPT_MIN_CHARS &&
        !EXCERPT_SKIP.test(s.heading) &&
        !/^tämä (laki|asetus|päätös) tulee voimaan/i.test(s.text),
    );
  const pick =
    usable.find((s) => EXCERPT_PREFER.test(s.heading)) ?? usable[0];
  if (!pick) return undefined;
  return { text: pick.text, ref: `${pick.num} ${pick.heading}`.trim() };
}

/**
 * Map every statute on a result page to a quote of its opening provision.
 *
 * Keyed by säädösnumero ("18/2026") so the caller can attach it to the item it
 * already parsed. The säädöskokoelma serves each statute twice; the first hit
 * wins, as everywhere else in this file.
 */
export function extractExcerpts(xml: string): Map<string, StatuteExcerpt> {
  const out = new Map<string, StatuteExcerpt>();
  let root: OrderedNode[];
  try {
    root = orderedParser.parse(xml) as OrderedNode[];
  } catch {
    return out; // excerpts are a bonus; never fail a crawl over them
  }
  const list = root.find((n) => tagOf(n) === "AknXmlList");
  if (!list) return out;
  const results = childrenOf(list).find((n) => tagOf(n) === "Results");
  if (!results) return out;

  for (const doc of childrenOf(results)) {
    if (tagOf(doc) !== "akomaNtoso") continue;
    const act = childrenOf(doc).find((n) =>
      ["act", "doc", "bill"].includes(tagOf(n)),
    );
    if (!act) continue;
    const parts = childrenOf(act);
    const preface = parts.find((n) => tagOf(n) === "preface");
    const body = parts.find((n) => tagOf(n) === "body");
    if (!preface || !body) continue;

    let statuteNumber = "";
    for (const [tag, node] of descend(childrenOf(preface))) {
      if (tag !== "docNumber") continue;
      statuteNumber = clean(orderedText(childrenOf(node, tag)));
      break;
    }
    if (!statuteNumber || out.has(statuteNumber)) continue;

    const sections: RawSection[] = [];
    for (const [tag, node] of descend(childrenOf(body))) {
      if (tag !== "section" && tag !== "article") continue;
      const kids = childrenOf(node, tag);
      const numEl = kids.find((k) => tagOf(k) === "num");
      const headEl = kids.find((k) => tagOf(k) === "heading");
      const rest = kids.filter((k) => !["num", "heading"].includes(tagOf(k)));
      sections.push({
        num: numEl ? clean(orderedText(childrenOf(numEl))) : "",
        heading: headEl ? clean(orderedText(childrenOf(headEl))) : "",
        text: clean(orderedText(rest)),
      });
      if (sections.length >= EXCERPT_SCAN) break;
    }
    const excerpt = pickExcerpt(sections);
    if (excerpt) out.set(statuteNumber, excerpt);
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const asArray = <T>(v: T | T[] | undefined): T[] =>
  v == null ? [] : Array.isArray(v) ? v : [v];

function textOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  if (v && typeof v === "object" && "#text" in v) {
    return String((v as { "#text": unknown })["#text"]);
  }
  return "";
}

/** Concatenate every string leaf under a parsed node (for body-text regexes). */
function collectText(node: unknown, out: string[] = [], depth = 0): string {
  if (depth > 40) return out.join(" ");
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
  } else if (Array.isArray(node)) {
    for (const v of node) collectText(v, out, depth + 1);
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k.startsWith("@_")) continue; // attributes are metadata, not text
      collectText(v, out, depth + 1);
    }
  }
  return out.join(" ");
}

const MONTHS: Record<string, string> = {
  tammikuuta: "01",
  helmikuuta: "02",
  maaliskuuta: "03",
  huhtikuuta: "04",
  toukokuuta: "05",
  kesäkuuta: "06",
  heinäkuuta: "07",
  elokuuta: "08",
  syyskuuta: "09",
  lokakuuta: "10",
  marraskuuta: "11",
  joulukuuta: "12",
};

/**
 * Read the entry-into-force date out of the statute's own closing formula
 * ("Tämä laki tulee voimaan 1 päivänä tammikuuta 2026").
 *
 * Säädöskokoelma documents carry no `inForce` metadata — only the consolidated
 * set does — so for amendments this sentence is the only machine-readable
 * source. Returns undefined for the open-ended form ("…päivänä, jona…").
 */
export function parseInForceDate(text: string): string | undefined {
  const m =
    /tulee\s+voimaan\s+(\d{1,2})\s*päivänä\s+(\p{L}+)\s+(\d{4})/iu.exec(text);
  if (!m) return undefined;
  const month = MONTHS[m[2].toLowerCase()];
  if (!month) return undefined;
  return `${m[3]}-${month}-${m[1].padStart(2, "0")}`;
}

/**
 * Pull the amended §§ and chapters out of an amending statute's title, e.g.
 * "Laki kilpailulain 44 a ja 47 §:n muuttamisesta" -> ["44 a §", "47 §"].
 * Display-only ("Muutetut kohdat" in the detail panel) and a weak input to the
 * impact heuristic, so a miss is harmless — an over-eager parse is not.
 */
export function parseAmendedSections(title: string): string[] {
  // Number lists tagged with their unit, in the order they appear:
  // "6 luvun 18 ja 45 §:n sekä 9 luvun 6 ja 13 §:n" -> 6:18, 6:45, 9:6, 9:13.
  const ref = /((?:\d+\s*[a-zA-Z]?\s*(?:,|ja|sekä)\s+)*\d+\s*[a-zA-Z]?)\s*(luvun|§)/g;
  const split = (list: string): string[] =>
    list
      .split(/\s*(?:,|\bja\b|\bsekä\b)\s*/)
      .map((n) => n.trim().replace(/\s+/g, "")) // "44 a" -> "44a"
      .filter(Boolean);

  const out: string[] = [];
  let chapters: string[] = [];
  for (const m of title.matchAll(ref)) {
    const numbers = split(m[1]);
    if (m[2] === "luvun") {
      // A chapter list not consumed by a following § stands on its own.
      for (const c of chapters) out.push(`${c} luku`);
      chapters = numbers;
      continue;
    }
    // Chapter:section only when the chapter is unambiguous.
    if (chapters.length === 1) {
      for (const s of numbers) out.push(`${chapters[0]}:${s}`);
    } else {
      out.push(...numbers);
    }
    chapters = [];
  }
  for (const c of chapters) out.push(`${c} luku`);
  return [...new Set(out)];
}

/** Pull one statute's fields out of its parsed <akomaNtoso> node. */
function toItem(node: Record<string, unknown>): FinlexItem | null {
  const act = (node.act ?? node.doc ?? node.bill) as
    | Record<string, any>
    | undefined;
  if (!act?.meta) return null;

  const work = act.meta.identification?.FRBRWork;
  const prop = act.meta.proprietary ?? {};
  const pf = act.preface?.p ?? {};

  const statuteNumber = textOf(pf.docNumber).trim(); // "58/2018"
  const title = textOf(pf.docTitle).replace(/\s+/g, " ").trim();
  if (!/^\d+[a-z]?\/\d{4}$/i.test(statuteNumber) || !title) return null;

  const dates = asArray<Record<string, string>>(work?.FRBRdate);
  const issued =
    dates.find((d) => d["@_name"] === "dateIssued")?.["@_date"] ??
    dates.find((d) => d["@_name"] === "datePublished")?.["@_date"];
  if (!issued) return null;

  const eif = prop.inForce?.dateEntryIntoForce?.["@_date"] as
    | string
    | undefined;
  const eli = work?.FRBRalias?.["@_value"] as string | undefined;
  const statuteType = (
    prop.typeStatute?.["@_refersTo"] as string | undefined
  )?.replace(/^#/, "");

  return {
    statuteNumber,
    title,
    dateIssued: issued,
    dateInForce: eif,
    // statute-consolidated is the current consolidated text, not an amendment.
    isAmendment: false,
    ...(eli ? { eli } : {}),
    ...(statuteType ? { statuteType } : {}),
  };
}

/** Amending acts of parliament only, from the säädöskokoelma. */
const AMENDING_TITLE = /muuttamisesta|kumoamisesta/i;

function toAmendmentItem(node: Record<string, unknown>): FinlexItem | null {
  const base = toItem(node);
  if (!base) return null;
  // Acts of parliament ("Laki …") only: the säädöskokoelma is dominated by
  // ministry decrees and notices that would swamp the radar.
  if (!/^laki\s/i.test(base.title)) return null;
  if (!AMENDING_TITLE.test(base.title)) return null;

  const act = (node.act ?? node.doc ?? node.bill) as Record<string, any>;
  const inForce = base.dateInForce ?? parseInForceDate(collectText(act?.body));
  const sections = parseAmendedSections(base.title);

  return {
    ...base,
    isAmendment: true,
    statuteType: base.statuteType ?? "act",
    ...(inForce ? { dateInForce: inForce } : {}),
    ...(sections.length ? { amendedSections: sections } : {}),
  };
}

/** One page of results: the parsed statutes and a quote of each one's
 *  opening provision, read from the same XML (see {@link extractExcerpts}). */
interface FinlexPage {
  nodes: Record<string, unknown>[];
  excerpts: Map<string, StatuteExcerpt>;
}

/**
 * Keyset cursor for the page after the one ending in `node`.
 *
 * Finlex retired `page=` (HTTP 400 "Request parameter page is deprecated",
 * first seen 2026-12): list endpoints now page by `lastSeen`, the expression
 * URI of the last result returned ("/akn/fi/act/statute/2026/661/fin@"), and
 * under `sortBy=dateIssued` also `lastSeenDateIssued`, that result's issue
 * date. Null when the node carries neither, i.e. we cannot ask for more.
 */
export interface FinlexCursor {
  lastSeen: string;
  lastSeenDateIssued: string;
}

export function pageCursor(
  node: Record<string, unknown> | undefined,
): FinlexCursor | null {
  const act = (node?.act ?? node?.doc ?? node?.bill) as
    | Record<string, any>
    | undefined;
  const id = act?.meta?.identification;
  const lastSeen = id?.FRBRExpression?.FRBRuri?.["@_value"] as
    | string
    | undefined;
  const issuedIn = (frbr: Record<string, any> | undefined) =>
    asArray<Record<string, string>>(frbr?.FRBRdate).find((d) => d["@_name"] === "dateIssued")?.["@_date"];
  const date = issuedIn(id?.FRBRWork) ?? issuedIn(id?.FRBRExpression);
  if (!lastSeen || !date) return null;
  return { lastSeen, lastSeenDateIssued: date };
}

async function fetchPage(
  searchUrl: string,
  year: number,
  cursor: FinlexCursor | null,
): Promise<FinlexPage> {
  const url = new URL(searchUrl);
  url.searchParams.set("startYear", String(year));
  url.searchParams.set("endYear", String(year));
  url.searchParams.set("langAndVersion", "fin@");
  url.searchParams.set("sortBy", "dateIssued");
  url.searchParams.set("limit", String(FINLEX_PAGE_LIMIT));
  if (cursor) {
    url.searchParams.set("lastSeen", cursor.lastSeen);
    url.searchParams.set("lastSeenDateIssued", cursor.lastSeenDateIssued);
  }

  for (let attempt = 0; attempt < FINLEX_MAX_RETRIES; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SOURCE_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        headers: { Accept: "application/xml", "User-Agent": USER_AGENT },
        signal: ctrl.signal,
      });
      if (res.status === 429) {
        // Finlex throttles hard; a sub-second backoff just burns the retries
        // and skips whole years. Honour Retry-After when it is sent.
        const retryAfter = Number(res.headers.get("retry-after"));
        const wait = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, FINLEX_MAX_BACKOFF_MS)
          : Math.min(1000 * 2 ** attempt, FINLEX_MAX_BACKOFF_MS);
        await sleep(wait);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await res.text();
      const parsed = parser.parse(xml) as {
        AknXmlList?: { Results?: { akomaNtoso?: unknown } };
      };
      return {
        nodes: asArray(
          parsed.AknXmlList?.Results?.akomaNtoso,
        ) as Record<string, unknown>[],
        excerpts: extractExcerpts(xml),
      };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error("429 backoff exhausted");
}

interface CrawlOptions {
  label: string;
  searchUrl: string;
  /** Years to fetch, in priority order — the budget is spent front to back. */
  years: number[];
  maxPagesPerYear: number;
  budgetMs: number;
  /** Node -> item, or null to skip (out of scope for this crawl). */
  toItem: (node: Record<string, unknown>) => FinlexItem | null;
  /** Where to start a year, or null for its beginning (see `recentStartCursor`). */
  startCursor?: (year: number) => FinlexCursor | null;
}

/**
 * Page one Finlex document set year by year, in the order given, and normalize.
 *
 * Order matters: when the wall-clock budget runs out (Finlex throttles hard),
 * the years we lose are the ones at the back of the list, so callers put the
 * recent window first (see `crawlYears`). A failing year is logged and
 * skipped; total failure throws so the caller falls back to the seed and, if
 * there is one, the archive.
 */
async function crawl(opts: CrawlOptions): Promise<RegulationEvent[]> {
  const byId = new Map<string, RegulationEvent>();
  const deadline = Date.now() + opts.budgetMs;
  let ok = 0;

  for (const year of opts.years) {
    if (Date.now() > deadline) {
      console.warn(`[${opts.label}] time budget reached, stopping at ${year}`);
      break;
    }
    try {
      let cursor: FinlexCursor | null = opts.startCursor?.(year) ?? null;
      for (let page = 1; page <= opts.maxPagesPerYear; page++) {
        if (Date.now() > deadline) {
          console.warn(`[${opts.label}] ${year}: time budget reached at page ${page}, newer acts not fetched`);
          break;
        }
        const { nodes, excerpts } = await fetchPage(opts.searchUrl, year, cursor);
        if (nodes.length === 0) break;
        for (const n of nodes) {
          const item = opts.toItem(n);
          if (!item) continue;
          const excerpt = excerpts.get(item.statuteNumber);
          const ev = normalizeFinlex(excerpt ? { ...item, excerpt } : item);
          if (ev && !byId.has(ev.id)) byId.set(ev.id, ev); // null = out of scope
        }
        if (nodes.length < FINLEX_PAGE_LIMIT) break;
        if (page === opts.maxPagesPerYear) {
          // Paging runs oldest to newest within a year, so a cap cuts off the
          // newest acts — never let that pass silently.
          console.warn(`[${opts.label}] ${year}: page cap ${page} reached, newer acts not fetched`);
          break;
        }
        const next = pageCursor(nodes[nodes.length - 1]);
        if (!next || next.lastSeen === cursor?.lastSeen) {
          console.warn(`[${opts.label}] ${year}: no page cursor, stopping at page ${page}`);
          break;
        }
        cursor = next;
        await sleep(FINLEX_SPACING_MS);
      }
      ok++;
      await sleep(FINLEX_SPACING_MS);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[${opts.label}] ${year}: skipped (${msg})`);
    }
  }
  // A year that failed part-way still fetched real pages: a delta run rides on
  // one year of one fetch, so throwing here would discard all of it.
  if (ok === 0 && byId.size === 0) throw new Error("all years failed");
  if (ok === 0) console.warn(`[${opts.label}] every year failed part-way; keeping ${byId.size} fetched`);
  return [...byId.values()];
}

/**
 * Finnish consolidated statutes, keyword-mapped to a domain, out-of-scope
 * statutes dropped. Live Finlex is bonus breadth on top of the committed seed.
 *
 * The recent window is crawled every run; older years arrive a rotating slice
 * at a time and persist through the archive, so history accumulates instead of
 * being re-rolled — and lost — on every build.
 */
export function fetchFinlex(only?: number[]): Promise<RegulationEvent[]> {
  const years = only ?? crawlYears({
    fromYear: FROM_YEAR,
    toYear: Math.min(TO_YEAR, new Date().getUTCFullYear()),
    recentFromYear: KEEP_FROM_YEAR,
    backfill: FINLEX_BACKFILL_YEARS,
  });
  console.log(`[finlex] years this run: ${years.join(", ")}`);
  return crawl({
    label: "finlex",
    searchUrl: CONSOLIDATED_URL,
    years,
    maxPagesPerYear: FINLEX_MAX_PAGES_PER_YEAR,
    budgetMs: FINLEX_BUDGET_MS,
    toItem,
  });
}

/**
 * Recent amending acts of parliament from the säädöskokoelma — the change
 * events the consolidated set cannot show. Limited to the last
 * {@link FINLEX_AMENDMENT_YEARS} years: that is where "what changed lately"
 * lives, and a full-history crawl of ~1500 statutes/year is not affordable.
 */
export function fetchFinlexAmendments(only?: number[]): Promise<RegulationEvent[]> {
  const lastYear = Math.min(TO_YEAR, new Date().getUTCFullYear());
  const first = Math.max(FROM_YEAR, lastYear - FINLEX_AMENDMENT_YEARS + 1);
  const years: number[] = [];
  for (let y = lastYear; y >= first; y--) years.push(y);
  if (only) years.splice(0, years.length, ...only);
  return crawl({
    label: "finlex-amendments",
    searchUrl: STATUTE_URL,
    years,
    maxPagesPerYear: FINLEX_AMENDMENT_MAX_PAGES_PER_YEAR,
    budgetMs: FINLEX_AMENDMENT_BUDGET_MS,
    toItem: toAmendmentItem,
  });
}

/** ISO date `days` before `today` (UTC). */
export function daysBefore(today: Date, days: number): string {
  return new Date(today.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * A cursor that starts `year` at acts issued on or after `since`.
 *
 * Finlex pages by keyset (`lastSeen`, `lastSeenDateIssued`) and accepts a
 * cursor it never issued, so the crawl can begin at a date rather than walk
 * the year from January. The cursor names the day before `since` and act 1
 * of the year, so no act issued on `since` itself is skipped. A year that
 * begins after `since` is crawled from its start (null).
 */
export function recentStartCursor(year: number, since: string): FinlexCursor | null {
  if (Number(since.slice(0, 4)) !== year) return null;
  const dayBefore = new Date(Date.parse(`${since}T00:00:00Z`) - 86_400_000)
    .toISOString()
    .slice(0, 10);
  return { lastSeen: `/akn/fi/act/statute/${year}/1/fin@`, lastSeenDateIssued: dayBefore };
}

/** Years from `since` up to `today`, newest first. */
export function recentYears(today: Date, since: string): number[] {
  const years: number[] = [];
  for (let y = today.getUTCFullYear(); y >= Number(since.slice(0, 4)); y--) years.push(y);
  return years;
}

/**
 * A recent Statute Book act as the radar shows it: an amending act through the
 * amendment rules (acts of parliament only, sections parsed), any other act as
 * the consolidated crawl would map it once Finlex consolidates it.
 */
export function toRecentItem(node: Record<string, unknown>): FinlexItem | null {
  const base = toItem(node);
  if (!base) return null;
  return AMENDING_TITLE.test(base.title) ? toAmendmentItem(node) : base;
}

/**
 * Statute Book acts issued on or after `since`: the newest law, before the
 * consolidated set has it and without paging the year from January. A full
 * run asks for the last `FINLEX_RECENT_DAYS` days before its year
 * crawls; a delta run asks for everything since the last dataset and nothing
 * else (see `syncPlan.ts`). The page cap follows the window's length.
 */
export function fetchFinlexRecent(opts: {
  since: string;
  budgetMs?: number;
  today?: Date;
}): Promise<RegulationEvent[]> {
  const today = opts.today ?? new Date();
  const { since } = opts;
  const days = Math.ceil((today.getTime() - Date.parse(`${since}T00:00:00Z`)) / 86_400_000);
  console.log(`[finlex-recent] acts issued since ${since}`);
  return crawl({
    label: "finlex-recent",
    searchUrl: STATUTE_URL,
    years: recentYears(today, since),
    maxPagesPerYear: pagesForDays(days),
    budgetMs: opts.budgetMs ?? FINLEX_RECENT_BUDGET_MS,
    toItem: toRecentItem,
    startCursor: (year) => recentStartCursor(year, since),
  });
}

export type BackfillSet = "amendments" | "consolidated";

export interface YearPage {
  events: RegulationEvent[];
  /** Cursor to resume from after this page. */
  cursor: FinlexCursor | null;
  /** True when this page was the year's last. */
  done: boolean;
}

/**
 * Page one year of one set to its end, resumably, for the one-off backfill
 * (`pipeline/backfill.ts`). Unlike `crawl()` there is no page cap and no
 * wall-clock budget: a 429 that outlasts `fetchPage`'s own retries pauses
 * (`pauseMs`, growing to 3×) and retries **the same cursor**, so the year is
 * never restarted from January. Pages are yielded one at a time so the caller
 * can checkpoint the cursor and the events.
 */
export async function* pageYear(opts: {
  set: BackfillSet;
  year: number;
  start: FinlexCursor | null;
  pauseMs: number;
  maxPauses: number;
  /** Pause between pages; the backfill runs gently, not fast. */
  spacingMs?: number;
}): AsyncGenerator<YearPage> {
  const searchUrl = opts.set === "amendments" ? STATUTE_URL : CONSOLIDATED_URL;
  const map = opts.set === "amendments" ? toAmendmentItem : toItem;
  let cursor = opts.start;
  let pauses = 0;
  for (;;) {
    let page: FinlexPage;
    try {
      page = await fetchPage(searchUrl, opts.year, cursor);
      pauses = 0;
    } catch (err) {
      if (++pauses > opts.maxPauses) throw err;
      const wait = opts.pauseMs * Math.min(pauses, 3);
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[backfill] ${opts.set} ${opts.year}: ${msg}; pause ${Math.round(wait / 60000)} min ` +
          `(${pauses}/${opts.maxPauses}) at ${cursor?.lastSeenDateIssued ?? "year start"}`,
      );
      await sleep(wait);
      continue;
    }
    const { nodes, excerpts } = page;
    const events: RegulationEvent[] = [];
    for (const n of nodes) {
      const item = map(n);
      if (!item) continue;
      const excerpt = excerpts.get(item.statuteNumber);
      const ev = normalizeFinlex(excerpt ? { ...item, excerpt } : item);
      if (ev) events.push(ev);
    }
    const next = nodes.length ? pageCursor(nodes[nodes.length - 1]) : null;
    const done = nodes.length < FINLEX_PAGE_LIMIT || !next || next.lastSeen === cursor?.lastSeen;
    yield { events, cursor: done ? cursor : next, done };
    if (done) return;
    cursor = next;
    await sleep(opts.spacingMs ?? FINLEX_SPACING_MS);
  }
}
