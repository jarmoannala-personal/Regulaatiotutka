# CLAUDE.md — Regulaatiotutka

Project memory for Claude Code. General working preferences live in
`~/dev/claude-memory/`; source-API gotchas for Finlex and EUR-Lex live in
`~/dev/claude-memory/finlex-opendata-api.md`. This file holds what is specific
to **this** repo.

## What this is

A static, backend-free visualization of Finnish and EU legislative change
2000→current year, aimed at companies (see `README.md` for the product story
and the three views). Vite + TypeScript + D3, no UI framework.

## Deployment: two targets, and the live one is manual

- **auski.idle.fi is the site people actually look at**:
  `https://auski.idle.fi/Regulaatiotutka/`. `./push_to_idle.sh` scp's `dist/*`
  to `auski@idle.fi:~/reg/`, which the host serves at the `/Regulaatiotutka/`
  URL path. That means the default Vite `base` (`/Regulaatiotutka/`) is already
  correct for this target — **do not** set `VITE_BASE` for it, or every asset
  404s.
- **The script publishes, it does not build.** It copies whatever is sitting in
  `dist/`. `npm run build` is now seconds and does **not** crawl — it keeps the
  dataset already on disk (`prebuild` = `ensure:data`). Use `npm run build:all`
  when the point is fresh data (a delta; `build:full` for the ~9 min full
  sync). The in-app *Tietoja* build date and
  the dataset's own `generatedAt` are separate for exactly this reason.
- **GitHub Pages** (`jarmoannala-personal.github.io/Regulaatiotutka/`) is built
  by `.github/workflows/deploy.yml` on push to `main`, on the monthly cron
  (`0 5 1 * *`), or via `workflow_dispatch`. **Only the cron (full sync) and
  `workflow_dispatch` (delta unless its `sync` input says full) crawl**; a push rebuilds the site and
  reuses the dataset already published, fetched by `ensure:data` from the live
  mirrors. Pages is therefore load-bearing: it is the first mirror
  `ensure:data` tries (idle.fi is the second). Pages was only enabled on
  2026-09-01; every earlier run failed at `configure-pages@v5` because the repo
  had no Pages site, which went unnoticed precisely because idle.fi is the real
  deployment.
- **The two copies drift.** Pages refreshes itself monthly; idle.fi refreshes
  only when someone builds and runs the script.

## Data model: the seed is the source of truth

- `pipeline/seed/seed-events.json` is **hand-curated and committed** — 78
  landmark FI/EU acts with hand-written Finnish summaries and deliberate impact
  tiers. It is the offline fallback and the baseline coverage promise.
- `public/data/regulations.v1.json` is **generated and gitignored**. Never edit
  it, and never treat it as a record of anything — every build overwrites it.
- `shared/schema.ts` is the single contract shared by pipeline and frontend.
  Changing it means changing both sides.
- **The seed wins field-by-field on id clashes** (`mergeSeed(live, seed)`):
  every value the seed states — summary, impact tier, domain, title — survives
  a crawl of the same act, and the live record only fills in what the seed
  leaves empty (`amendedSections`, `eli`). Until 2026-09-03 the merge was the
  other way round (`dedupeEvents(live, seed)`, live wins the whole record),
  which silently replaced **46 of the 78 hand-written summaries** with the
  statute's own title on every build. A crawl can never write a summary, so it
  must never overwrite one. The pipeline logs
  `curated summaries kept: 78/78` and warns if any are lost.
- Seed ids are also exempt from the `MAX_EVENTS` cap
  (`capEvents(..., seedIds)`), so a growing live result set can never push a
  curated landmark off the radar.
- **Three kinds of summary, and `summarySource` says which.** `curated` is the
  seed's hand-written prose. `excerpt` is a **verbatim quote of the statute's
  own opening provision** (usually "1 § Lain tarkoitus" / "Soveltamisala"),
  lifted from the Finlex document the crawl already downloads — real text the
  pipeline cannot get wrong because it did not write it. Neither means
  `summary: ""`: EU acts (CELLAR publishes no abstract) and FI documents with
  no usable section. The UI renders an excerpt as a blockquote labelled "Ote
  säädöstekstistä, 1 § …", curated prose as a plain paragraph, and nothing as
  a plain note — never the title twice. `hasSummary()` in `src/util/format.ts`
  is what asks; it trusts `summarySource` and falls back to the old
  title-vs-summary prefix comparison for a dataset published before
  2026-09-03. See `decisions/2026-09-03-statute-excerpts-as-summaries.md`.
- **Excerpts need the order-preserving parse.** `extractExcerpts()` in
  `sources/finlex.ts` re-parses each result page with `preserveOrder: true`,
  because the default `fast-xml-parser` config groups children by tag name and
  so lifts inline `<ref>` citations out of their sentence ("passilain1
  momentissa" for "passilain (671/2006) 1 momentissa"). Never quote statute
  text from the other parse.

### Editing the seed — verification is mandatory

Wrong statute numbers, rates and dates are the failure mode that matters here:
this app looks authoritative, so a fabricated reference is worse than a missing
one. A 2026-08 audit found a VAT entry whose statute number pointed at an
unrelated kipsikäsittely subsidy decree, plus four dates taken from OJ
publication instead of adoption.

**Never write a statute number, rate, date or summary from memory.** Fetch the
act and read it:

```sh
# statute as published (this is where amendment laws live)
curl -s "https://opendata.finlex.fi/finlex/avoindata/v1/akn/fi/act/statute/2025/1390/fin@"
```

Then run both checks:

```sh
npm run validate:seed   # offline: shape, ids, domains, dates in range, summary ≤280
npm run verify:seed     # network: every statuteNumber/CELEX resolves, dates match source
npm run verify:seed -- fi:10/2026 eu:32026L0470   # just the entries you touched
```

`validate:seed` runs in CI before the build. `verify:seed` is network-bound and
rate-limited, so it is manual/periodic — run it after every seed edit and
occasionally to catch drift. **Neither script can check whether a summary is
*true*** — that is on the author, from the statute text.

Conventions for new entries:

- FI id `fi:{statuteNumber}`, EU id `eu:{celex}` — `validate:seed` enforces the
  match.
- `dateAnnounced` = Finlex `dateIssued` / CELLAR `work_date_document`
  (**adoption**, not OJ publication) so seed and live data land on the same
  point of the timeline.
- Source URLs: `finlex.fi/fi/lainsaadanto/{year}/{num}` (consolidated) or
  `…/lainsaadanto/saadoskokoelma/{year}/{num}` (as published); EUR-Lex
  `legal-content/FI/TXT/?uri=CELEX:{celex}`. The old `/fi/laki/ajantasa/…`
  paths only 308-redirect.
- Summaries: Finnish, ≤280 chars, plain language, state what changed and for
  whom. Finnish typography — en dash `–` not `—`, comma before *vaan*/*mutta*,
  `25,5 %` with a space.
- Only the eight domains in `shared/schema.ts`. If a law does not fit one, leave
  it out rather than forcing a misleading tag (that is why the CER critical-
  infrastructure act and Yleistukilaki are not in the seed — and note
  Yleistukilaki 48/2026 is unemployment benefit, not business subsidy).

## Pipeline behaviour worth knowing

- `TO_YEAR` derives from the current year — do not pin it again.
- **Three live sources.** Finlex `statute-consolidated` (acts in force, all
  years), Finlex `statute` = säädöskokoelma (recent amending acts — the
  consolidated set never contains "Laki X:n muuttamisesta", so without this
  crawl no amendment is visible), and EUR-Lex CELLAR.
- **The two Finlex crawls must stay sequential, amendments first, with
  `FINLEX_COOLDOWN_MS` between them.** In parallel they 429 each other out
  ("all years failed"); back to back, the consolidated crawl's throttling
  swallows the amendment crawl whole. Both failure modes were observed.
  Amendments go first because they are the freshest and the scarcest.
- **The dataset accumulates: the last published dataset is an input.**
  `pipeline/archive.ts` loads it (local file, then the same mirrors
  `ensureData` uses) and merges it *after* the live events, so a freshly
  crawled record wins on the fields it carries and the archive fills the rest
  and supplies what this run did not reach. `REBUILD=1 npm run pipeline` rebuilds from sources alone.
  Archived `keyword` records are re-tagged offline against the current
  `domainMap` on load (`refreshKeywordDomains`) — EuroVoc-`tagged` ones are
  left alone — so a rule change reaches old records without a re-crawl. What
  it cannot reach is old *rejections*: a statute the domain map dropped was
  never in the dataset, and only a re-crawl of that year brings it in.
- **Delta by default, full monthly** (`pipeline/syncPlan.ts`, see
  `decisions/2026-12-14-delta-sync.md`). `npm run pipeline` / `build:all` is a
  *delta*: only `finlex-recent` from the archive's `generatedAt` − 60 days
  (`SYNC_MARGIN_DAYS`) and EUR-Lex for the years that window touches; no
  amendment or consolidated year crawls. `SYNC=full` (`pipeline:full`,
  `build:full`, the monthly cron) runs everything below — that is what picks
  up Finlex's later consolidation/corrections of older acts. `CRAWL_YEARS=2022`
  re-crawls just those years and always means full. No archive, a
  `seed-fallback` archive, `REBUILD=1`, or an archive older than
  `SYNC_MAX_DELTA_DAYS` (150) forces full: a delta without an
  archive would publish a few weeks of data that then becomes the archive.
  The archive merge is field-by-field (`mergeArchive`): live wins on what it
  carries, so a Statute Book record never erases the consolidated record's
  `dateInForce`/`eli`. The recent fetch's page cap follows the window
  (`pagesForDays`) and a hit cap is logged — paging runs oldest→newest, so a
  silent cap would drop the newest acts.
- **Historical gaps are filled by `npm run backfill -- 2019 2020`** (or
  `2000-2023`; `BACKFILL_SETS=amendments|consolidated`), not by the regular
  crawls, which cap pages, have a budget and restart each year from January —
  under the throttle they never finish a year. The backfill pages a year to
  its end, pauses 5–15 min on 429s and retries the same cursor, and
  checkpoints events (into the dataset) and cursor
  (`pipeline/.backfill-state.json`) every 25 pages, so re-running resumes it.
  It keeps `generatedAt`. Check completeness per month, not per year: a year
  that stops in August looks fine in a yearly total. See
  `decisions/2026-12-14-resumable-backfill.md`.
- **The dataset file has a second writer**: Taloushallintoalan-tilastot's
  daily job (`tools/daily-news.sh`, launchd 11:40) runs `npm run pipeline`
  here and reads `public/data/regulations.v1.json` directly. Pipeline and
  backfill serialise on `public/data/.dataset.lock` (`pipeline/lock.ts`); a
  manual crawl around 11:40 also shares Finlex's throttle with it.
- **Amending decrees are dropped by design.** `toRecentItem` routes any
  "…muuttamisesta/kumoamisesta" title to `toAmendmentItem`, which keeps acts of
  parliament (`Laki …`) only. A missing "Valtioneuvoston asetus … muuttamisesta"
  is that rule, not throttling (1135/2026 on 2026-12-14 was exactly this).
- **The consolidated crawl no longer sweeps 2000→now every run.**
  `crawlYears` fetches the recent window (`KEEP_FROM_YEAR`→now) first, then
  `FINLEX_BACKFILL_YEARS` (4) older years on a slice that advances monthly, so
  the monthly schedule covers 2000–2023 in six runs and a throttled run costs
  a backfill year, not this year's law. Amendments still crawl their own
  recent window only.
- Finlex fetches the years **in the order the caller lists them** under a
  per-crawl wall-clock budget, recent window first, so a throttled run loses a
  backfill year rather than this year's statutes.
  Expect the amendment crawl to cover roughly the current year per build —
  Finlex's throttle allows only a few hundred requests before 429s, and the
  säädöskokoelma returns every statute **twice** at 10 per page (an API quirk,
  not filterable), so a single year is ~300 pages.
- **Finlex pages by keyset cursor, not `page=`** (retired with HTTP 400 in
  early 2026-12; the pipeline logs it only as "all years failed").
  `pageCursor()` in `sources/finlex.ts` builds `lastSeen` +
  `lastSeenDateIssued` from the last result. A 400 on every year means the API
  changed, not throttling — reproduce one request with curl before re-running.
- **The newest acts come from `finlex-recent`, not the consolidated crawl.**
  Finlex adds an act to the consolidated set only after consolidating it, and
  the amendment crawl pages each year from January and loses to the 429
  throttle, so on 8.12.2026 the dataset stopped at 27.11. `fetchFinlexRecent`
  starts at today − 45 days with a synthetic cursor (`recentStartCursor`); the
  API accepts a cursor it never issued. It runs first, before the throttle.
- Finlex 429s are aggressive and any bulk scan poisons the next few minutes;
  backoff is seconds with `Retry-After`. If a local run shows many
  "429 backoff exhausted" lines, wait before re-running rather than tuning.
- `MAX_EVENTS` (20000 since the 2026-12-14 all-years backfill; 6000 before, 2500 until it bound on every build) exempts the seed
  **and** everything from `KEEP_FROM_YEAR` onwards. The cap may only cost
  historical breadth, never recent law. 2500 events = 1.9 MB raw, ~235 kB
  gzipped, so the real ceiling is D3 rendering, not bandwidth.
- Amendment metadata is parsed, not given: the säädöskokoelma carries no
  `inForce` field, so `dateInForce` comes from the statute's own closing
  formula ("Tämä laki tulee voimaan 1 päivänä tammikuuta 2026") and
  `amendedSections` from the title. Both parsers — and `pickExcerpt` /
  `extractExcerpts` — are exported from `sources/finlex.ts` and are the right
  place to add a regression test if they ever misfire.
- The pipeline **always exits 0**. A data-source outage must never fail the
  build — it degrades to the archive if there is one (`origin` stays
  `pipeline`, and `sourceVersion` carries `archive-YYYY-MM-DD` with no live
  source beside it), and to `origin: "seed-fallback"` with the UI banner when
  there is neither.
- `pipeline/normalize/domainMap.ts` is what decides whether a live law appears
  at all — no rule matches, `normalizeFinlex` returns null, the statute is
  gone. Finnish inflection matters: `\bdata\b` never matches "datan". When a
  known law is missing from the dataset, check this file first.
  **`FI_KEYWORD_RULES` is order-sensitive**: `domainFromTitle` returns the
  first match, so `data_protection` sits ahead of `employment_labour`
  ("yksityisyyden suojasta työelämässä" stays privacy) and
  `employment_labour` ahead of `tax_duties` (an employer levy is workforce
  law, not tax — the tax rule's standalone `maksu` used to take it).
  `pipeline/normalize/domainMap.test.ts` pins that ordering; `npm test` now
  covers `pipeline/**/*.test.ts` too.
- `npm run dev` and `npm run build` no longer crawl; `dev:all` / `build:all`
  are the explicit refresh paths. `pipeline/ensureData.ts` is what makes that
  safe — local file, then live mirror, then (cold checkout only) the crawl.
  It validates what a mirror serves before writing, so an HTML error page can
  never land in `public/data/`.

## List view: sort + date scrubber

The list toolbar carries the sort control (*Annettu / Voimaan*) and, beside it,
a two-thumb month-range scrubber (`src/list/rangeScrubber.ts`). The range is
`listRange: { from, to }` as `YYYY-MM` strings, `null` = unbounded, so the
default filters nothing, persists as nothing and writes no fragment key. It
ranges over **whichever date the sort uses**, and it is one more conjunct
after the facet filters and the search (`passesListFilters` in
`src/util/match.ts`) — never a replacement for them. Undated acts fail any
bounded range. The track spans the data's years, not the coverage years,
because in-force dates run ahead. List-only: the other views keep the cursor.
See `decisions/2026-09-04-list-date-scrubber.md`.

## In-app documentation (Ohje ja dokumentaatio)

`src/panel/docs.ts` is a full-screen Finnish documentation view, opened by a
button inside the *Tietoja* card (`about.ts` now takes the dataset and hands it
on). Two rules: **no factual number is written in the prose** — totals, the
per-domain table, the per-year bars, the thinnest years, `generatedAt` and the
human-readable `sourceVersion` are all computed from the loaded dataset at open
time, so the page cannot drift from the data; and the *Rajoitukset* section
names the real mechanisms (throttled year coverage, the keyword domain gate,
amendments = acts of parliament only, EU-only graph edges, heuristic impact
tier, parsed in-force dates), because a service that looks this authoritative
has to say where it is thin. Screenshots live in `public/docs/*.jpg`, captured
from the live site and lazy-loaded — the one part that goes stale on a UI
change. The TOC scrolls the article and never touches `location.hash`, which
belongs to the app's shareable state. See
`decisions/2026-09-05-in-app-documentation.md`.

## Atom feeds

`pipeline/buildFeeds.ts` runs in `prebuild` after `ensure:data` and writes
`public/feeds/*.xml` (gitignored): `kaikki.xml` plus one per domain, newest 50
by `dateAnnounced`. Entry ids (`tag:` from the event id) and `updated` (the
act's own date) come from the data, never the build, so rebuilds and the two
hosts emit identical entries. Text follows the summary rules — never
generated. See `decisions/2026-11-23-static-atom-feeds.md`.

## URL fragment = shareable state

`src/state/urlState.ts` mirrors the shareable subset of the store (view,
dimension, filters, list sort and date range, query, selected act, timeline
cursor) into `location.hash`, e.g.
`#view=list&jur=FI&from=2015&to=2020&id=fi:1390/2025`. Two rules worth keeping: **a link is a snapshot** — any shared key the fragment omits is at its
*default*, not at whatever the recipient's localStorage has, so the sender and
the recipient see the same page; and **only non-default values are written**,
so the default state has no fragment at all. Play mode and speed stay
device-local; the graph's zoom is not state. The codec is pure and covered by
`npm test` (node:test via tsx, `tsconfig.test.json`). See
`decisions/2026-09-04-url-fragment-state.md`.

## Conventions

- Version bumps: `npm run bump` (patch) or edit `version` for a minor; the
  version, git SHA and build date show in the in-app *Tietoja* dialog.
- Significant decisions go in `decisions/YYYY-MM-DD-{topic}.md`.
- Non-urgent follow-ups go in `IDEAS.md` (nothing there is committed work).
