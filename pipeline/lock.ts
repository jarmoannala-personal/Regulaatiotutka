import { mkdir, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { OUTPUT_PATH } from "./config.js";

/**
 * Serialise writers of the dataset file. The pipeline (also run daily by the
 * Taloushallintoalan-tilastot job) reads the dataset as its archive and writes
 * it back minutes later; a backfill writing in between would be overwritten.
 * Both take this lock: the pipeline for its whole read→write, the backfill
 * only for each merge-and-write. `mkdir` is atomic, so the directory is the
 * lock; one older than `staleMs` is from a killed run and is taken over.
 */
export async function withDatasetLock<T>(
  repoRoot: string,
  fn: () => Promise<T>,
  { waitMs = 45 * 60_000, staleMs = 60 * 60_000, label = "pipeline" } = {},
): Promise<T> {
  const lock = resolve(repoRoot, dirname(OUTPUT_PATH), ".dataset.lock");
  await mkdir(dirname(lock), { recursive: true });
  const deadline = Date.now() + waitMs;
  let warned = false;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > staleMs) {
        console.warn(`[${label}] removing stale dataset lock (${Math.round(age / 60000)} min old)`);
        await rm(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error("dataset lock still held after waiting");
      if (!warned) console.log(`[${label}] dataset is locked by another run, waiting…`);
      warned = true;
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
