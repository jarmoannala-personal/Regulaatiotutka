## Decision: Pipeline runs are a delta sync by default; the year-by-year crawls run only in a full sync (monthly cron, `SYNC=full`, `CRAWL_YEARS`)

## Context: On 2026-12-14 a `build:all` run re-crawled the amendment years 2024–2026 from January, the consolidated years 2024–2026 and a backfill slice (2000–2003). The dataset already accumulates through the archive, so nearly all of that was data we already had. It also used up Finlex's throttle budget: the 2026 amendment crawl and the 2026 consolidated crawl were both skipped after 429 errors, while the year 2000 was attempted. That run added 2 acts. Only the 45-day `finlex-recent` fetch brought in anything new.

## Alternatives considered:
- Keep the full crawl on every run and tune budgets and cooldowns. That treats the symptom: the waste stays, and so does the 429 exposure.
- Shrink `KEEP_FROM_YEAR`/`FINLEX_AMENDMENT_YEARS` to the current year only. Still pages the current year from January (~300 Statute Book pages), which is where the throttle bites.
- Delta from a fixed `today − N days`. Simpler, but a gap between runs longer than N silently loses acts.

## Reasoning: With the archive as input, only the change since the last dataset needs fetching. The Statute Book can be paged from a date (keyset cursor, `recentStartCursor`), so a delta is a few dozen pages instead of hundreds. Anchoring the window on the archive's `generatedAt` − 60 days means a long gap widens the window instead of losing acts. The margin covers publication lag behind the issue date the fetch filters on, and a run whose fetch failed while `generatedAt` still advanced. Corrections and consolidation of older acts only appear in the consolidated set, so that crawl stays: in the monthly full sync, and on demand for given years (`CRAWL_YEARS=2022`).

Safeguards that come with it:
- No archive, `REBUILD=1`, or an archive older than 150 days forces full. A delta with no archive would publish a few weeks of data, and that data would become the next archive.
- The archive merge is now field-by-field (`mergeArchive`). A delta re-fetches recent acts from the Statute Book, which has no `dateInForce`/`eli` for non-amending acts, and the old whole-record merge would have erased those fields from the archived consolidated records.
- The recent fetch's page cap scales with the window (`pagesForDays`), and hitting it is logged. Paging runs oldest to newest, so a silent cap would drop the newest acts.
- `sourceVersion` counts the recent fetch as `finlex-saadoskokoelma`, so a delta run does not read as an archive-only outage.

## Trade-offs accepted: Between full syncs, Finlex's later edits to older acts (consolidation, in-force dates, repeals, corrected titles) appear only monthly. Acts the domain rules reject can only enter through a full crawl of their year. A delta run does not re-crawl the current year's consolidated set, so a non-amending act's `dateInForce` stays empty until the next full sync (Statute Book acts carry none). The delta has been verified by unit tests only so far. Its first live run is the real test: check its log for the `sync:` line, the page-cap warning and the item counts.
