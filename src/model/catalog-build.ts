// ---------------------------------------------------------------------------
// The model catalog's published document, built from its sources.
//
// Three sources, one document:
//   - `catalog-data.json`: models.dev, written by `bun run sync-models`.
//   - `catalog-nebius.json`: the Nebius account's own listing, written by
//     `bun run sync-nebius`.
//   - `catalog-reasoning.json`: hand-maintained, from probes and the providers'
//     docs: how each model accepts a reasoning instruction.
//
// `bun run emit:catalog` writes `catalog/v1/catalog.json` from them, and
// `test/unit/catalog.test.ts` fails when the committed document differs. The
// build refuses sources that break a rule below, so the document never ships a
// model the engine cannot drive.
//
// CATALOG_VERSION moves like the contract's: a minor version adds (a field, a
// `control`, a provider), a major removes or repurposes one. Models come and go
// with every sync and move neither.
// ---------------------------------------------------------------------------

import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { CatalogModel } from "./catalog.ts";
import modelsDevData from "./catalog-data.json";
import nebiusData from "./catalog-nebius.json";
import reasoningData from "./catalog-reasoning.json";
import {
  PROVIDER_DIALECTS,
  type Reasoning,
  REASONING_REQUIRED,
  ReasoningSchema,
} from "./reasoning.ts";

/** The published document's version. */
export const CATALOG_VERSION = "1.0";

const usd = (description: string) => Type.Number({ minimum: 0, description });
const tokens = (description: string) => Type.Integer({ minimum: 0, description });

const RateCard = {
  input: usd("USD per 1M input tokens."),
  output: usd("USD per 1M output tokens."),
  cacheRead: Type.Optional(usd("USD per 1M cached input tokens read.")),
  cacheWrite: Type.Optional(usd("USD per 1M input tokens written to the cache.")),
  reasoning: Type.Optional(usd("USD per 1M reasoning tokens.")),
};

const ModelSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    name: Type.String(),
    family: Type.Optional(Type.String()),
    cost: Type.Object(
      {
        ...RateCard,
        tiers: Type.Optional(
          Type.Array(
            Type.Object(
              {
                aboveInputTokens: tokens("The card applies to a prompt longer than this."),
                ...RateCard,
              },
              { additionalProperties: false },
            ),
            { description: "Rate cards for longer prompts, ascending." },
          ),
        ),
      },
      { additionalProperties: false },
    ),
    limits: Type.Object(
      {
        context: tokens("The context window."),
        output: tokens("The largest output the platform asks for."),
      },
      { additionalProperties: false },
    ),
    capabilities: Type.Object(
      { toolCall: Type.Boolean(), reasoning: Type.Boolean(), attachment: Type.Boolean() },
      { additionalProperties: false },
    ),
    modalities: Type.Object(
      { input: Type.Array(Type.String()), output: Type.Array(Type.String()) },
      { additionalProperties: false },
    ),
    knowledgeCutoff: Type.Optional(Type.String()),
    releaseDate: Type.Optional(Type.String()),
    deprecated: Type.Optional(Type.Boolean()),
    reasoning: Type.Optional(ReasoningSchema),
  },
  { additionalProperties: false },
);

const ProviderSchema = Type.Object(
  {
    name: Type.String(),
    defaultReasoning: Type.Optional(ReasoningSchema),
    models: Type.Record(Type.String(), ModelSchema),
  },
  { additionalProperties: false },
);

export const CatalogDocumentSchema = Type.Object(
  {
    description: Type.String(),
    version: Type.String({ pattern: "^\\d+\\.\\d+$" }),
    providers: Type.Record(Type.String(), ProviderSchema),
  },
  { additionalProperties: false },
);

export type CatalogDocument = Static<typeof CatalogDocumentSchema>;
export type CatalogProvider = Static<typeof ProviderSchema>;

// The type the agent reads a model as is the type the document carries.
type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
export type _ModelMatches = Assert<
  Equals<Omit<CatalogModel, "provider">, Static<typeof ModelSchema>>
>;

type SourceModel = Omit<CatalogModel, "provider" | "reasoning">;
type ModelSource = Record<string, { name: string; models: Record<string, SourceModel> }>;
type ReasoningEntry = Reasoning & { note?: string };
type ReasoningSource = Record<
  string,
  { about?: string; default?: ReasoningEntry; models: Record<string, ReasoningEntry> }
>;

export interface CatalogSources {
  /** The synced providers, in the order the document lists them. */
  models: ModelSource;
  reasoning: ReasoningSource;
}

/** The committed sources. */
export function committedSources(): CatalogSources {
  return {
    models: { ...modelsDevData, ...nebiusData } as ModelSource,
    reasoning: reasoningData as unknown as ReasoningSource,
  };
}

/** A reasoning entry without its source-only `note`. */
function published(entry: ReasoningEntry): Reasoning {
  const { note: _note, ...reasoning } = entry;
  return reasoning as Reasoning;
}

/** What is wrong with a Google budget, if anything. */
function googleBudgetProblem(entry: Extract<Reasoning, { control: "budget" }>): string | undefined {
  const { min, max, canDisable } = entry;
  if (min === undefined || max === undefined || canDisable === undefined) {
    return "is a Google budget without min, max and canDisable";
  }
  // The engine floors a budget at max(min, 1024): a ceiling under that would
  // send a budget above the model's own maximum.
  if (max <= min || max < 1024) return `has a budget range ${min}..${max} the engine cannot use`;
  return undefined;
}

/** What is wrong with one reasoning entry for `provider`, if anything. */
function entryProblem(provider: string, entry: Reasoning): string | undefined {
  if (!Value.Check(ReasoningSchema, entry)) {
    const first = [...Value.Errors(ReasoningSchema, entry)][0];
    return `is not a reasoning entry (${first?.path || "/"}: ${first?.message})`;
  }
  const dialect = PROVIDER_DIALECTS[provider];
  if (!dialect) return `is on ${provider}, whose engine builder takes no reasoning entries`;
  if (!dialect.controls.includes(entry.control)) {
    return `has control "${entry.control}", which ${provider} does not speak (${dialect.controls.join(", ")})`;
  }
  const values =
    entry.control === "effort" ? entry.efforts : entry.control === "level" ? entry.levels : [];
  const unknown = values.filter((v) => !dialect.values?.includes(v));
  if (unknown.length) return `names ${unknown.join(", ")}, not on ${provider}'s wire`;
  if (provider === "google" && entry.control === "budget") return googleBudgetProblem(entry);
  return undefined;
}

function modelProblems(provider: string, id: string, model: SourceModel): string[] {
  if (!Value.Check(ModelSchema, model)) {
    const first = [...Value.Errors(ModelSchema, model)][0];
    return [`${provider}:${id} is not a catalog model (${first?.path}: ${first?.message})`];
  }
  const problems: string[] = [];
  if (model.id !== id) problems.push(`${provider}:${id} carries id "${model.id}"`);
  // Every budget is `context - …`, so a model with no window, or one whose
  // output fills it, resolves a zero message budget and fails every turn.
  if (model.limits.context <= 0) problems.push(`${provider}:${id} declares no context window`);
  else if (model.limits.output >= model.limits.context) {
    problems.push(`${provider}:${id} has an output limit that fills its context window`);
  }
  return problems;
}

/** What is wrong with one provider's reasoning entries and default. */
function providerReasoningProblems(
  provider: string,
  source: ReasoningSource[string],
  catalog: ModelSource[string],
): string[] {
  const problems: string[] = [];
  if (source.default) {
    const problem =
      source.default.control === "unmeasured"
        ? "is unmeasured, which says nothing to fall back to"
        : entryProblem(provider, published(source.default));
    if (problem) problems.push(`${provider}'s default ${problem}`);
  }
  for (const [id, entry] of Object.entries(source.models)) {
    const model = catalog.models[id];
    if (!model) problems.push(`${provider}:${id} has a reasoning entry but is not in the catalog`);
    else if (!model.capabilities.reasoning) {
      problems.push(`${provider}:${id} has a reasoning entry but does not reason`);
    }
    const problem = entryProblem(provider, published(entry));
    if (problem) problems.push(`${provider}:${id}'s reasoning entry ${problem}`);
  }
  return problems;
}

/** The reasoning models of a provider in REASONING_REQUIRED that have no entry. */
function unclassifiedProblems(sources: CatalogSources): string[] {
  const problems: string[] = [];
  for (const provider of REASONING_REQUIRED) {
    const entries = sources.reasoning[provider]?.models ?? {};
    for (const [id, model] of Object.entries(sources.models[provider]?.models ?? {})) {
      if (model.capabilities.reasoning && !(id in entries)) {
        problems.push(
          `${provider}:${id} reasons but has no reasoning entry: measure what it takes and add it ` +
            `to catalog-reasoning.json (or mark it unmeasured, with the reason)`,
        );
      }
    }
  }
  return problems;
}

function reasoningProblems(sources: CatalogSources): string[] {
  const problems: string[] = [];
  for (const [provider, source] of Object.entries(sources.reasoning)) {
    const catalog = sources.models[provider];
    if (catalog) problems.push(...providerReasoningProblems(provider, source, catalog));
    else problems.push(`catalog-reasoning.json names provider "${provider}", which has no models`);
  }
  return [...problems, ...unclassifiedProblems(sources)];
}

/**
 * Build the published document from its sources. Throws, naming every problem,
 * when the sources break a rule.
 */
export function buildCatalog(sources: CatalogSources = committedSources()): CatalogDocument {
  const problems: string[] = [];
  const providers: CatalogDocument["providers"] = {};
  for (const [provider, { name, models }] of Object.entries(sources.models)) {
    const reasoning = sources.reasoning[provider];
    const out: CatalogProvider = {
      name,
      ...(reasoning?.default ? { defaultReasoning: published(reasoning.default) } : {}),
      models: {},
    };
    for (const [id, model] of Object.entries(models)) {
      problems.push(...modelProblems(provider, id, model));
      const entry = reasoning?.models[id];
      out.models[id] = entry ? { ...model, reasoning: published(entry) } : { ...model };
    }
    providers[provider] = out;
  }
  problems.push(...reasoningProblems(sources));
  if (problems.length) {
    throw new Error(
      `The catalog sources break ${problems.length} rule(s):\n  ${problems.join("\n  ")}`,
    );
  }
  return {
    description:
      "nimblebrain-agent's model catalog: each model's limits, cost, capabilities, modalities, " +
      "deprecation, and how it accepts a reasoning instruction. Generated; see the repository's README.",
    version: CATALOG_VERSION,
    providers,
  };
}
