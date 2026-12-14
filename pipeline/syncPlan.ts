/**
 * What a pipeline run fetches: a delta since the last published dataset, or a
 * full sync of the year-by-year crawls.
 *
 * The dataset accumulates (see `archive.ts`), so once an act is in it a run
 * has no reason to fetch it again. A **delta** run therefore asks only for the
 * Statute Book acts issued since the last dataset was generated, minus a
 * margin, and EUR-Lex for the same years. A **full** run is the year-by-year
 * crawl — the recent window, the amendment years and a rotating backfill slice
 * — which is what notices that Finlex has corrected or consolidated an older
 * act. Full runs on the monthly schedule; delta is the default.
 */

export type SyncMode = "delta" | "full";

export interface SyncPlan {
  mode: SyncMode;
  /** First issue date (YYYY-MM-DD) the Statute Book fetch asks for. */
  since: string;
  /** Why this mode, for the log. */
  reason: string;
}

export interface SyncPlanOptions {
  /** `SYNC` from the environment: "full", "delta", or unset (= delta). */
  requested?: string;
  /** `generatedAt` of the archive, or null when there is none. */
  archiveGeneratedAt: string | null;
  /** `origin` of the archive; a "seed-fallback" one is no base for a delta. */
  archiveOrigin?: string;
  /** Years named by `CRAWL_YEARS`: a targeted re-crawl is always full. */
  crawlYears?: number[] | null;
  today: Date;
  /** Days re-fetched before the archive's `generatedAt`. */
  marginDays: number;
  /** A delta longer than this pages too far; run full instead. */
  maxDeltaDays: number;
  /** The Statute Book window a full run fetches first. */
  fullRecentDays: number;
}

const DAY_MS = 86_400_000;
const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function planSync(opts: SyncPlanOptions): SyncPlan {
  const today = opts.today.getTime();
  const full = (reason: string): SyncPlan => ({
    mode: "full",
    since: isoDate(today - opts.fullRecentDays * DAY_MS),
    reason,
  });

  const requested = (opts.requested ?? "").trim().toLowerCase();
  if (requested === "full") return full("SYNC=full");
  if (opts.crawlYears?.length) return full(`CRAWL_YEARS=${opts.crawlYears.join(",")}`);
  if (requested !== "" && requested !== "delta") {
    return full(`unknown SYNC=${opts.requested}, running full`);
  }
  // Without an archive a delta would publish a dataset of a few weeks, and
  // that dataset would become the next run's archive.
  if (!opts.archiveGeneratedAt) return full("no archive to build on");
  if (opts.archiveOrigin === "seed-fallback") return full("archive is the seed fallback");
  const generated = Date.parse(opts.archiveGeneratedAt);
  if (Number.isNaN(generated)) return full("archive has no valid generatedAt");

  // The margin covers acts published days after their issue date (the fetch
  // filters by issue date) and a run whose Statute Book fetch failed while
  // `generatedAt` still advanced, since the pipeline always writes.
  const since = Math.min(generated, today) - opts.marginDays * DAY_MS;
  const days = Math.ceil((today - since) / DAY_MS);
  if (days > opts.maxDeltaDays) {
    return full(`archive is ${days - opts.marginDays} days old, too far for a delta`);
  }
  return { mode: "delta", since: isoDate(since), reason: `since archive of ${opts.archiveGeneratedAt.slice(0, 10)}` };
}

/**
 * Page cap for a Statute Book fetch spanning `days`. Finlex issues ~1500
 * statutes a year and returns each twice at 10 a page, so a day is ~0.8
 * pages on average; 2.5 per day plus slack leaves room for the December rush
 * (the wall-clock budget, not this cap, is what bounds the run).
 */
export function pagesForDays(days: number): number {
  return Math.ceil(Math.max(days, 1) * 2.5) + 20;
}

/** `CRAWL_YEARS=2022,2023` → [2023, 2022]; empty or invalid → null. */
export function parseCrawlYears(
  value: string | undefined,
  fromYear: number,
  toYear: number,
): number[] | null {
  if (!value?.trim()) return null;
  const years = value
    .split(/[,\s]+/)
    .filter(Boolean)
    .map(Number)
    .filter((y) => Number.isInteger(y) && y >= fromYear && y <= toYear);
  return years.length ? [...new Set(years)].sort((a, b) => b - a) : null;
}
