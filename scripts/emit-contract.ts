#!/usr/bin/env bun
/**
 * Write the contract document from `src/contract/schema.ts`.
 *
 *   bun run emit:contract           write contract/v1/contract.json
 *   bun run emit:contract --check   exit 1 if the committed file differs
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { contractDocument } from "../src/contract/schema.ts";

const CONTRACT_PATH = join(import.meta.dir, "..", "contract", "v1", "contract.json");

const text = `${JSON.stringify(contractDocument(), null, 2)}\n`;
if (process.argv.includes("--check")) {
  let committed = "";
  try {
    committed = readFileSync(CONTRACT_PATH, "utf8");
  } catch {}
  if (committed !== text) {
    process.stderr.write("contract/v1/contract.json is stale: run bun run emit:contract\n");
    process.exit(1);
  }
} else {
  mkdirSync(dirname(CONTRACT_PATH), { recursive: true });
  writeFileSync(CONTRACT_PATH, text);
}
