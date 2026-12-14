/**
 * One-off, resumable backfill of whole Finlex years:
 *
 *   npm run backfill -- 2019 2020           # both sets for those years
 *   BACKFILL_SETS=consolidated npm run backfill -- 2000-2023
 *
 * The regular crawls stop at a page cap or a wall-clock budget and restart a
 * year from January, so under Finlex's throttle a year is never finished. This
 * pages each year to its end, pausing on throttling and retrying the same
 * cursor, and checkpoints both the events (merged into the dataset under the
 * dataset lock) and the cursor (`pipeline/.backfill-state.json`, gitignored),
 * so a killed run resumes where it stopped. Safe to re-run: finished
 * year/sets are skipped; delete the state file to redo them.
 *
 * It keeps the dataset's `generatedAt`: that date anchors the next delta
 * sync's window, and a backfill fetches no recent acts.
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RegulationDataset, RegulationEvent } from "../shared/schema.js";
import { FROM_YEAR, OUTPUT_PATH, SEED_PATH, TO_YEAR } from "./config.js";
import { capEvents, dedupeEvents, mergeArchive, mergeSeed, withinCoverage } from "./dedupe.js";
import { withDatasetLock } from "./lock.js";
import { pageYear, type BackfillSet, type FinlexCursor } from "./sources/finlex.js";
import { buildDataset, writeDataset } from "./writeDataset.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE_PATH = resolve(repoRoot, "pipeline/.backfill-state.json");
const FLUSH_EVERY_PAGES = 25;
// Gentle by default — there is no hurry, and Finlex is a shared public
// service. Override with BACKFILL_SPACING_MS / BACKFILL_COOLDOWN_MS.
const SPACING_MS = Number(process.env.BACKFILL_SPACING_MS ?? 2_000);
const COOLDOWN_MS = Number(process.env.BACKFILL_COOLDOWN_MS ?? 5 * 60_000);

interface SetState { cursor: FinlexCursor | null; done: boolean; pages: number; kept: number }
type State = Record<string, SetState>;

export function parseYearArgs(args: string[], from: number, to: number): number[] {
  const years = new Set<number>();
  for (const a of args.flatMap((s) => s.split(","))) {
    const m = /^(\d{4})(?:-(\d{4}))?$/.exec(a.trim());
    if (!m) continue;
    const [lo, hi] = [Number(m[1]), Number(m[2] ?? m[1])].sort((x, y) => x - y);
    for (let y = Math.max(lo, from); y <= Math.min(hi, to); y++) years.add(y);
  }
  return [...years].sort((a, b) => b - a);
}

async function loadState(): Promise<State> {
  try {
    return JSON.parse(await readFile(STATE_PATH, "utf8")) as State;
  } catch {
    return {};
  }
}

async function flush(batch: RegulationEvent[], seed: RegulationEvent[]): Promise<number> {
  if (batch.length === 0) return 0;
  return withDatasetLock(repoRoot, async () => {
    const path = resolve(repoRoot, OUTPUT_PATH);
    const current = JSON.parse(await readFile(path, "utf8")) as RegulationDataset;
    const before = current.events.length;
    const seedIds = new Set(seed.map((e) => e.id));
    const merged = capEvents(
      withinCoverage(mergeSeed(mergeArchive(dedupeEvents(batch), current.events), seed), FROM_YEAR, TO_YEAR),
      seedIds,
    );
    const next = buildDataset(merged, current.origin, current.sourceVersion, current.edges ?? []);
    next.generatedAt = current.generatedAt;
    await writeDataset(next, repoRoot);
    return next.events.length - before;
  }, { label: "backfill" });
}

async function main(): Promise<void> {
  const years = parseYearArgs(process.argv.slice(2), FROM_YEAR, TO_YEAR);
  if (years.length === 0) {
    console.error("usage: npm run backfill -- 2019 2020 | 2000-2023");
    process.exitCode = 1;
    return;
  }
  const sets = (process.env.BACKFILL_SETS ?? "amendments,consolidated")
    .split(",").map((s) => s.trim()).filter((s): s is BackfillSet => s === "amendments" || s === "consolidated");
  const seed = JSON.parse(await readFile(resolve(repoRoot, SEED_PATH), "utf8")) as RegulationEvent[];
  const state = await loadState();
  const save = () => writeFile(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
  console.log(`[backfill] years ${years.join(", ")}; sets ${sets.join(", ")}`);

  for (const year of years) {
    for (const set of sets) {
      const key = `${set}:${year}`;
      const s = (state[key] ??= { cursor: null, done: false, pages: 0, kept: 0 });
      if (s.done) {
        console.log(`[backfill] ${key}: already complete (${s.pages} pages, ${s.kept} kept)`);
        continue;
      }
      if (s.cursor) console.log(`[backfill] ${key}: resuming at ${s.cursor.lastSeenDateIssued}`);
      let batch: RegulationEvent[] = [];
      let pagesSinceFlush = 0;
      for await (const page of pageYear({ set, year, start: s.cursor, pauseMs: 5 * 60_000, maxPauses: 12, spacingMs: SPACING_MS })) {
        batch.push(...page.events);
        s.pages++;
        s.kept += page.events.length;
        pagesSinceFlush++;
        if (page.done || pagesSinceFlush >= FLUSH_EVERY_PAGES) {
          const added = await flush(batch, seed);
          s.cursor = page.cursor;
          s.done = page.done;
          await save();
          console.log(
            `[backfill] ${key}: page ${s.pages}, reached ${page.cursor?.lastSeenDateIssued ?? "-"}, ` +
              `${batch.length} kept this batch, dataset +${added}${page.done ? " — year complete" : ""}`,
          );
          batch = [];
          pagesSinceFlush = 0;
        }
      }
      await new Promise((r) => setTimeout(r, COOLDOWN_MS));
    }
  }
  console.log("[backfill] done");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[backfill] stopped:", err instanceof Error ? err.message : err);
    console.error("[backfill] progress is saved; run the same command again to resume");
    process.exitCode = 1;
  });
}
