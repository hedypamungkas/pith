import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { TestProject } from "vitest/node";

const SETUP_TIMEOUT_MS = 60_000;

declare module "vitest" {
  export interface ProvidedContext {
    /** Path of an empty PGlite data directory, packed as a tar file. */
    pgliteSnapshot: string;
  }
}

/**
 * Vitest global setup: create one empty database per test run and save it to a file.
 * Creating a database (`initdb`) is nearly all of PGlite's start time, and it gets much
 * slower when several test files do it at once. Each test file loads a copy instead.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  // If a step here never finished, Node would exit with code 0 and no test would run.
  const stuck = setTimeout(() => {
    throw new Error("Creating the PGlite snapshot did not finish");
  }, SETUP_TIMEOUT_MS);
  const db = await PGlite.create();
  const dump = await db.dumpDataDir("none");
  await db.close();
  const dir = await mkdtemp(join(tmpdir(), "pith-pglite-"));
  const file = join(dir, "empty.tar");
  await writeFile(file, Buffer.from(await dump.arrayBuffer()));
  clearTimeout(stuck);
  project.provide("pgliteSnapshot", file);
  return () => rm(dir, { recursive: true, force: true });
}
