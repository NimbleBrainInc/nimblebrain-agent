import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv";
import {
  buildCatalog,
  CATALOG_VERSION,
  type CatalogSources,
  CatalogDocumentSchema,
  committedSources,
} from "../../src/model/catalog-build.ts";
import { getModel, listModels, listProviders } from "../../src/model/catalog.ts";
import { formatJson } from "../../src/model/format-json.ts";

const ROOT = join(import.meta.dir, "..", "..");
const COMMITTED = join(ROOT, "catalog", "v1", "catalog.json");

/** The committed sources, with `edit` applied to a copy. */
function sourcesWith(edit: (s: CatalogSources) => void): CatalogSources {
  const s = structuredClone(committedSources());
  edit(s);
  return s;
}

describe("the catalog document", () => {
  test("is committed as its sources build it (run bun run emit:catalog)", () => {
    expect(readFileSync(COMMITTED, "utf8")).toBe(formatJson(buildCatalog()));
  });

  test("names its version", () => {
    expect(buildCatalog().version).toBe(CATALOG_VERSION);
    expect(CATALOG_VERSION).toMatch(/^\d+\.\d+$/);
  });

  test("holds to its schema", () => {
    const validate = new Ajv({ strict: false, allErrors: true }).compile(CatalogDocumentSchema);
    const doc = JSON.parse(readFileSync(COMMITTED, "utf8"));
    expect(validate(doc), JSON.stringify(validate.errors)).toBe(true);
  });

  test("carries every synced model as its source has it, and only adds reasoning", () => {
    const { models } = committedSources();
    expect(listProviders()).toEqual(Object.keys(models));
    for (const [provider, source] of Object.entries(models)) {
      expect(listModels(provider).map(({ reasoning: _r, provider: _p, ...m }) => m)).toEqual(
        Object.values(source.models),
      );
    }
  });

  test("is what the agent reads", () => {
    expect(getModel("openai", "gpt-5-pro")?.reasoning).toEqual({
      control: "effort",
      efforts: ["high"],
    });
    expect(getModel("anthropic", "claude-opus-4-7")?.reasoning).toEqual({ control: "adaptive" });
  });
});

describe("the catalog build", () => {
  const reasoningModel = (id: string) => ({
    id,
    name: id,
    cost: { input: 1, output: 2 },
    limits: { context: 100_000, output: 8_000 },
    capabilities: { toolCall: true, reasoning: true, attachment: false },
    modalities: { input: ["text"], output: ["text"] },
  });

  test("accepts the committed sources", () => {
    expect(() => buildCatalog()).not.toThrow();
  });

  for (const provider of ["anthropic", "openai", "xai", "greenpt"]) {
    test(`refuses a ${provider} reasoning model with no reasoning entry`, () => {
      const sources = sourcesWith((s) => {
        s.models[provider]!.models["new-model"] = reasoningModel("new-model");
      });
      expect(() => buildCatalog(sources)).toThrow(`${provider}:new-model reasons but has no`);
    });
  }

  test("accepts an unmeasured entry, with its reason, as an entry", () => {
    const sources = sourcesWith((s) => {
      s.models.openai!.models["new-model"] = reasoningModel("new-model");
      s.reasoning.openai!.models["new-model"] = { control: "unmeasured", reason: "unreachable" };
    });
    expect(() => buildCatalog(sources)).not.toThrow();
  });

  for (const provider of ["google", "cloudflare", "nebius"]) {
    test(`leaves a ${provider} reasoning model without an entry, as before`, () => {
      const sources = sourcesWith((s) => {
        s.models[provider]!.models["new-model"] = reasoningModel("new-model");
      });
      expect(() => buildCatalog(sources)).not.toThrow();
    });
  }

  test("refuses an entry for a model the catalog does not have", () => {
    const sources = sourcesWith((s) => {
      s.reasoning.google!.models["gemini-typo"] = { control: "level", levels: ["low"] };
    });
    expect(() => buildCatalog(sources)).toThrow(
      "google:gemini-typo has a reasoning entry but is not",
    );
  });

  test("refuses an entry for a model that does not reason", () => {
    const sources = sourcesWith((s) => {
      s.models.xai!.models.plain = {
        ...reasoningModel("plain"),
        capabilities: { toolCall: true, reasoning: false, attachment: false },
      };
      s.reasoning.xai!.models.plain = { control: "fixed" };
    });
    expect(() => buildCatalog(sources)).toThrow("xai:plain has a reasoning entry but does not");
  });

  test("refuses a dialect or a value the provider's engine builder cannot send", () => {
    const dialect = sourcesWith((s) => {
      s.reasoning.openai!.models["gpt-5"] = { control: "level", levels: ["low"] };
    });
    expect(() => buildCatalog(dialect)).toThrow('control "level", which openai does not speak');
    const value = sourcesWith((s) => {
      s.reasoning.openai!.models["gpt-5"] = { control: "effort", efforts: ["none"] };
    });
    expect(() => buildCatalog(value)).toThrow("names none, not on openai's wire");
  });

  test("refuses a Google budget the engine cannot use", () => {
    const partial = sourcesWith((s) => {
      s.reasoning.google!.models["gemini-2.5-pro"] = { control: "budget", min: 128 };
    });
    expect(() => buildCatalog(partial)).toThrow("Google budget without min, max and canDisable");
    const low = sourcesWith((s) => {
      s.reasoning.google!.models["gemini-2.5-pro"] = {
        control: "budget",
        min: 0,
        max: 512,
        canDisable: true,
      };
    });
    expect(() => buildCatalog(low)).toThrow("budget range 0..512");
  });

  test("refuses a model whose output limit fills its context window", () => {
    const sources = sourcesWith((s) => {
      s.models.cloudflare!.models["big-out"] = {
        ...reasoningModel("big-out"),
        limits: { context: 8_000, output: 8_000 },
      };
    });
    expect(() => buildCatalog(sources)).toThrow("cloudflare:big-out has an output limit");
  });
});
