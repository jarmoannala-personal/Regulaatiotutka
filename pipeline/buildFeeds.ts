/**
 * Write `public/feeds/*.xml` from the dataset on disk. Runs in `prebuild`
 * after `ensure:data`, so Vite copies the feeds into `dist/` on every build.
 * Like the pipeline, it never fails the build: no dataset, no feeds.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RegulationDataset } from "../shared/schema.js";
import { OUTPUT_PATH } from "./config.js";
import { buildFeed, feedSpecs } from "./feeds.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const feedDir = resolve(repoRoot, "public/feeds");

async function main(): Promise<void> {
  let dataset: RegulationDataset;
  try {
    dataset = JSON.parse(
      await readFile(resolve(repoRoot, OUTPUT_PATH), "utf8"),
    ) as RegulationDataset;
  } catch (err) {
    console.warn(`[feeds] no dataset, skipping: ${(err as Error).message}`);
    return;
  }
  await rm(feedDir, { recursive: true, force: true });
  await mkdir(feedDir, { recursive: true });
  const specs = feedSpecs();
  for (const spec of specs) {
    await writeFile(
      resolve(feedDir, `${spec.slug}.xml`),
      buildFeed(spec, dataset.events),
      "utf8",
    );
  }
  console.log(`[feeds] wrote ${specs.length} Atom feeds to public/feeds/`);
}

main().catch((err) => {
  console.warn(`[feeds] failed, skipping: ${(err as Error).message}`);
});
