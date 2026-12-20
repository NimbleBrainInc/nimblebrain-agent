import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { CONTRACT_VERSION, contractDocument } from "../../src/contract/schema.ts";

const COMMITTED = join(import.meta.dir, "..", "..", "contract", "v1", "contract.json");

function compiled() {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  ajv.addSchema(contractDocument());
  const id = contractDocument().$id as string;
  return (def: string) => {
    const validate = ajv.getSchema(`${id}#/$defs/${def}`);
    if (!validate) throw new Error(`no definition ${def}`);
    return validate;
  };
}

describe("the contract document", () => {
  test("is committed as src/contract/schema.ts writes it (run bun run emit:contract)", () => {
    expect(JSON.parse(readFileSync(COMMITTED, "utf8"))).toEqual(contractDocument());
  });

  test("names its version, the one the agent announces", () => {
    expect(contractDocument().version).toBe(CONTRACT_VERSION);
    expect(CONTRACT_VERSION).toMatch(/^\d+\.\d+$/);
  });

  test("compiles as JSON Schema 2020-12, every definition and every location", () => {
    const def = compiled();
    const doc = contractDocument() as {
      $defs: Record<string, unknown>;
      locations: { schema: string }[];
    };
    for (const name of Object.keys(doc.$defs)) expect(typeof def(name)).toBe("function");
    for (const { schema } of doc.locations) expect(doc.$defs[schema]).toBeDefined();
  });

  test("holds a turn report to its shape", () => {
    const report = compiled()("PromptResponseMeta");
    const usage = { inputTokens: 100, outputTokens: 7, cacheReadTokens: 50 };
    expect(
      report({
        "nimblebrain-agent/stopReason": "complete",
        "nimblebrain-agent/usage": {
          calls: [{ model: "anthropic:m", purpose: "turn", usage, llmMs: 812 }],
          total: usage,
        },
      }),
    ).toBe(true);
    // A call with a negative wall time, or with no wall time, is not the contract.
    const bad = (call: Record<string, unknown>) =>
      report({
        "nimblebrain-agent/stopReason": "complete",
        "nimblebrain-agent/usage": { calls: [call], total: usage },
      });
    expect(bad({ model: "anthropic:m", purpose: "turn", usage, llmMs: -1 })).toBe(false);
    expect(bad({ model: "anthropic:m", purpose: "turn", usage })).toBe(false);
    expect(bad({ model: "anthropic:m", purpose: "fold", usage, llmMs: 1 })).toBe(false);
    // Time to first token is optional; a negative one is not the contract.
    expect(bad({ model: "anthropic:m", purpose: "turn", usage, llmMs: 812, ttftMs: 240 })).toBe(
      true,
    );
    expect(bad({ model: "anthropic:m", purpose: "turn", usage, llmMs: 812, ttftMs: -1 })).toBe(
      false,
    );
  });

  test("lets a newer host send a session option this version does not name", () => {
    const options = compiled()("SessionOptions");
    expect(options({ model: "anthropic:m", someFutureOption: 1 })).toBe(true);
    expect(options({ maxIterations: 0 })).toBe(false);
    expect(options({ compaction: true })).toBe(false);
  });
});
