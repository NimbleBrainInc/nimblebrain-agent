#!/usr/bin/env bun
/**
 * Write the model catalog document from its sources (`src/model/catalog-build.ts`).
 *
 *   bun run emit:catalog           write catalog/v1/catalog.json
 *   bun run emit:catalog --check   exit 1 if the committed file differs
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildCatalog } from "../src/model/catalog-build.ts";
import { formatJson } from "../src/model/format-json.ts";

const CATALOG_PATH = join(import.meta.dir, "..", "catalog", "v1", "catalog.json");

let text: string;
try {
  text = formatJson(buildCatalog());
} catch (err) {
  process.stderr.write(`${(err as Error).message}\n`);
  process.exit(1);
}
if (process.argv.includes("--check")) {
  let committed = "";
  try {
    committed = readFileSync(CATALOG_PATH, "utf8");
  } catch {}
  if (committed !== text) {
    process.stderr.write("catalog/v1/catalog.json is stale: run bun run emit:catalog\n");
    process.exit(1);
  }
} else {
  mkdirSync(dirname(CATALOG_PATH), { recursive: true });
  writeFileSync(CATALOG_PATH, text);
}
