import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { RegulationEvent } from "../shared/schema.js";
import {
  FINLEX_COOLDOWN_MS,
  FINLEX_DELTA_BUDGET_MS,
  FINLEX_RECENT_DAYS,
  FROM_YEAR,
  SEED_PATH,
  SYNC_MARGIN_DAYS,
  SYNC_MAX_DELTA_DAYS,
  TO_YEAR,
} from "./config.js";
import {
  capEvents,
  dedupeEvents,
  mergeArchive,
  mergeSeed,
  withinCoverage,
} from "./dedupe.js";
import { loadArchive } from "./archive.js";
import { withDatasetLock } from "./lock.js";
import { fetchEurLex } from "./sources/eurlex.js";
import { fetchEurLexEdges } from "./sources/eurlexEdges.js";
import { fetchFinlex, fetchFinlexAmendments, fetchFinlexRecent } from "./sources/finlex.js";
import { parseCrawlYears, planSync } from "./syncPlan.js";
import { buildDataset, writeDataset } from "./writeDataset.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Run a source, logging and swallowing failure so the build never breaks. */
async function runSource<T>(
  name: string,
  fn: () => Promise<T[]>,
): Promise<T[]> {
  try {
    const items = await fn();
    console.log(`[pipeline] ${name}: ${items.length} items`);
    return items;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[pipeline] ${name}: skipped (${msg})`);
    return [];
  }
}

async function loadSeed(): Promise<RegulationEvent[]> {
  const raw = await readFile(resolve(repoRoot, SEED_PATH), "utf8");
  return JSON.parse(raw) as RegulationEvent[];
}

// The whole read-archive → write cycle holds the dataset lock, so a backfill
// (pipeline/backfill.ts) never writes in between and gets overwritten.
async function main(): Promise<void> {
  await withDatasetLock(repoRoot, run);
}

async function run(): Promise<void> {
  // The seed is read first so the archive can be told which ids it curates:
  // the keyword rules must not re-tag or drop a hand-picked landmark.
  const seed = await loadSeed();
  const seedIds = new Set(seed.map((e) => e.id));
  // `REBUILD=1` rebuilds from sources alone — the escape hatch for when the
  // archive itself is what needs discarding.
  const rebuild = process.env.REBUILD === "1";

  // The archive is read first: whether this run is a delta or a full sync
  // depends on whether there is one, and on how old it is.
  const archive = rebuild ? null : await loadArchive(seedIds);
  const today = new Date();
  // `CRAWL_YEARS=2022` re-crawls just those years (always a full run), e.g.
  // to pick up Finlex's later corrections to them, instead of the rotation.
  const onlyYears = parseCrawlYears(process.env.CRAWL_YEARS, FROM_YEAR, TO_YEAR);
  const plan = planSync({
    requested: rebuild ? "full" : process.env.SYNC,
    archiveGeneratedAt: archive?.generatedAt ?? null,
    archiveOrigin: archive?.origin,
    crawlYears: onlyYears,
    today,
    marginDays: SYNC_MARGIN_DAYS,
    maxDeltaDays: SYNC_MAX_DELTA_DAYS,
    fullRecentDays: FINLEX_RECENT_DAYS,
  });
  console.log(
    `[pipeline] sync: ${plan.mode} (${plan.reason}), Statute Book since ${plan.since}` +
      (plan.mode === "full" && onlyYears ? `, years ${onlyYears.join(", ")}` : ""),
  );

  const none: RegulationEvent[] = [];
  let recent: RegulationEvent[], amendments = none, finlex = none, eurlex: RegulationEvent[];
  if (plan.mode === "delta") {
    // Only what is new since the last dataset: the Statute Book from `since`
    // and EUR-Lex for the years that window touches. The archive supplies
    // everything else, so none of the year-by-year crawls run.
    const euYears: number[] = [];
    for (let y = today.getUTCFullYear(); y >= Number(plan.since.slice(0, 4)); y--) euYears.push(y);
    [recent, eurlex] = await Promise.all([
      runSource("finlex-recent", () =>
        fetchFinlexRecent({ since: plan.since, budgetMs: FINLEX_DELTA_BUDGET_MS, today }),
      ),
      runSource("eurlex", () => fetchEurLex(euYears)),
    ]);
  } else {
    // The two Finlex crawls hit the same rate-limited host, so they run in
    // sequence with a cooldown — in parallel they simply 429 each other out,
    // and back to back the first one's throttling eats the second one whole.
    // The recent-acts fetch goes first (the newest acts land even on a day
    // the throttle eats the rest), then amendments (the change events the
    // consolidated set cannot show), then the consolidated years. EUR-Lex is
    // a different service and runs alongside them.
    [[recent, amendments, finlex], eurlex] = await Promise.all([
      (async () => {
        // A targeted re-crawl (`CRAWL_YEARS`) is about those years: the recent
        // fetch would only spend the throttle budget ahead of them.
        const recentActs = onlyYears
          ? []
          : await runSource("finlex-recent", () => fetchFinlexRecent({ since: plan.since, today }));
        if (!onlyYears) await new Promise((r) => setTimeout(r, FINLEX_COOLDOWN_MS));
        const amend = await runSource("finlex-amendments", () =>
          fetchFinlexAmendments(onlyYears ?? undefined),
        );
        await new Promise((r) => setTimeout(r, FINLEX_COOLDOWN_MS));
        const consolidated = await runSource("finlex", () => fetchFinlex(onlyYears ?? undefined));
        return [recentActs, amend, consolidated] as const;
      })(),
      runSource("eurlex", () => fetchEurLex(onlyYears ?? undefined)),
    ]);
  }

  // Consolidated first: for a statute present in both sets its metadata is
  // richer (entry into force, ELI), and dedupe keeps the first id it sees.
  const live = dedupeEvents(...[finlex, recent, amendments, eurlex]);
  // The archive goes last: a record this run fetched wins on every field it
  // carries, and the archive fills the rest — the fields a thinner live record
  // lacks, and every act this run did not reach (in a delta run, nearly all).
  const accumulated = archive ? mergeArchive(live, archive.events) : live;
  if (archive) {
    console.log(
      `[pipeline] archive: ${archive.events.length} events from ` +
        `${archive.source} (generated ${archive.generatedAt}), ` +
        `${accumulated.length - live.length} kept that this crawl did not ` +
        `reach, ${archive.retagged} re-tagged, ${archive.dropped} dropped ` +
        `by the current domain rules`,
    );
  } else {
    console.log(
      rebuild
        ? "[pipeline] REBUILD=1: archive skipped, sources only"
        : "[pipeline] archive: none available, sources only",
    );
  }
  // The seed is always merged for baseline coverage, and it is the source of
  // truth on the acts it curates: `mergeSeed` keeps its summary, impact tier,
  // domain and title while taking the live record's extra metadata. Seed ids
  // are also never dropped by the size cap.
  const merged = capEvents(
    withinCoverage(mergeSeed(accumulated, seed), FROM_YEAR, TO_YEAR),
    seedIds,
  );

  // The curated summaries are the only written prose in the dataset, and a
  // crawl must never be able to overwrite one again unnoticed.
  const summariesById = new Map(merged.map((e) => [e.id, e.summary]));
  const lostSummaries = seed.filter(
    (e) => summariesById.get(e.id) !== e.summary,
  );
  if (lostSummaries.length > 0) {
    console.warn(
      `[pipeline] curated summaries lost: ${lostSummaries.length}/` +
        `${seed.length} (${lostSummaries.map((e) => e.id).join(", ")})`,
    );
  } else {
    console.log(`[pipeline] curated summaries kept: ${seed.length}/${seed.length}`);
  }

  // What share of the dataset now says something. `excerpt` is the statute's
  // own opening provision, quoted; the rest (EU acts, and FI documents with no
  // usable section) carry no text at all and the UI states that plainly.
  const curated = merged.filter((e) => e.summarySource === "curated").length;
  const excerpts = merged.filter((e) => e.summarySource === "excerpt").length;
  console.log(
    `[pipeline] summaries: ${curated + excerpts}/${merged.length} ` +
      `(${curated} curated, ${excerpts} sourced excerpts)`,
  );

  // A crawl that returned nothing but an archive that did still serves real
  // published data, so it is not the offline case the banner is for — the
  // sourceVersion below is where that run says the crawl contributed nothing.
  const origin = accumulated.length > 0 ? "pipeline" : "seed-fallback";
  const sourceVersion = [
    finlex.length ? "finlex-rest-v1" : null,
    amendments.length || recent.length ? "finlex-saadoskokoelma" : null,
    eurlex.length ? "eurlex-cellar" : null,
    archive && accumulated.length > live.length
      ? `archive-${archive.generatedAt.slice(0, 10)}`
      : null,
    "seed-2026-08",
  ]
    .filter(Boolean)
    .join("+");

  // Experimental: EU legal-relationship edges among the kept events.
  const celexSet = new Set(
    merged
      .filter((e) => e.jurisdiction === "EU" && e.celex)
      .map((e) => e.celex as string),
  );
  let edges: Awaited<ReturnType<typeof fetchEurLexEdges>> = [];
  if (celexSet.size > 0) {
    edges = await runSource("eurlex-edges", () =>
      fetchEurLexEdges(celexSet),
    );
  }

  const dataset = buildDataset(merged, origin, sourceVersion, edges);
  const outPath = await writeDataset(dataset, repoRoot);

  console.log(
    `[pipeline] wrote ${dataset.counts.total} events ` +
      `(FI ${dataset.counts.fi}, EU ${dataset.counts.eu}) ` +
      `${edges.length} edges origin=${origin} -> ${outPath}`,
  );
}

// Never fail the build on data problems: log and exit 0.
main().catch((err) => {
  console.error("[pipeline] fatal:", err);
  process.exitCode = 0;
});
