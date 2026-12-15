/**
 * Model Catalog — provides model metadata, pricing, capabilities, and how each
 * model accepts a reasoning instruction.
 *
 * Reads the published document, `catalog/v1/catalog.json`, which
 * `bun run emit:catalog` builds from its sources (`catalog-build.ts`).
 */

import catalogDocument from "../../catalog/v1/catalog.json";
import { log } from "../observability/log.ts";
import type { CatalogDocument } from "./catalog-build.ts";
import {
  type GoogleThinkingLevel,
  type GreenptWireEffort,
  OPENAI_EFFORTS,
  type OpenAIWireEffort,
  type Reasoning,
  type XAIWireEffort,
} from "./reasoning.ts";

export {
  GOOGLE_THINKING_LEVELS,
  type GoogleThinkingLevel,
  GREENPT_EFFORTS,
  type GreenptEffort,
  type GreenptWireEffort,
  OPENAI_EFFORTS,
  type OpenAIEffort,
  type OpenAIWireEffort,
  type Reasoning,
  XAI_EFFORTS,
  type XAIEffort,
  type XAIWireEffort,
} from "./reasoning.ts";

// ============================================================================
// Types
// ============================================================================

export interface ModelCost {
  /** USD per 1M input tokens */
  input: number;
  /** USD per 1M output tokens */
  output: number;
  /** USD per 1M cached input tokens (read) */
  cacheRead?: number;
  /** USD per 1M cache write tokens */
  cacheWrite?: number;
  /** USD per 1M reasoning tokens */
  reasoning?: number;
  /**
   * Rate cards for longer prompts, ascending by `aboveInputTokens`. A call
   * whose prompt (every input-side token, cached or not) exceeds a tier's
   * threshold bills every bucket at that tier's rates instead of the base
   * ones. Absent for a model with one rate card.
   */
  tiers?: ModelCostTier[];
}

/** One prompt-length rate card; the rates have the same units as `ModelCost`. */
export interface ModelCostTier {
  /** The tier applies to a call whose prompt is longer than this many tokens. */
  aboveInputTokens: number;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}

export interface ModelLimits {
  /** Max context window tokens */
  context: number;
  /** Max output tokens */
  output: number;
}

export interface ModelCapabilities {
  toolCall: boolean;
  reasoning: boolean;
  attachment: boolean;
}

export interface CatalogModel {
  id: string;
  provider: string;
  name: string;
  cost: ModelCost;
  limits: ModelLimits;
  capabilities: ModelCapabilities;
  modalities: { input: string[]; output: string[] };
  family?: string;
  knowledgeCutoff?: string;
  releaseDate?: string;
  deprecated?: boolean;
  /** How the model accepts a reasoning instruction, where that is recorded. */
  reasoning?: Reasoning;
}

// ============================================================================
// Catalog
// ============================================================================

type CatalogData = Record<
  string,
  {
    name: string;
    defaultReasoning?: Reasoning;
    models: Record<string, Omit<CatalogModel, "provider">>;
  }
>;

const data: CatalogData = (catalogDocument as unknown as CatalogDocument).providers;

/**
 * Reverse lookup: bare model id → owning provider. Built once at module
 * load (O(N) over all catalog entries). Lets `findProviderForModelId`
 * answer in O(1) and gives us a place to surface duplicate ids — if the
 * same id is declared under two providers, routing of the bare id silently
 * depends on JSON insertion order, which is not a contract we want.
 *
 * Logs a warning rather than throwing: duplicates are a data hygiene
 * issue, not a fatal one. The first-seen provider wins, matching prior
 * behavior.
 */
const idToProvider: Map<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [provider, p] of Object.entries(data)) {
    for (const id of Object.keys(p.models)) {
      const existing = map.get(id);
      if (existing) {
        log.warn(
          `[catalog] Duplicate model id "${id}" appears in providers "${existing}" and "${provider}". ` +
            `findProviderForModelId will return "${existing}" (first seen); routing of the bare id ` +
            `should not depend on iteration order. Qualify with "<provider>:" or rename one entry.`,
        );
      } else {
        map.set(id, provider);
      }
    }
  }
  return map;
})();

/**
 * Look up a model by provider and model ID.
 * Returns undefined if not in catalog.
 */
export function getModel(provider: string, modelId: string): CatalogModel | undefined {
  const p = data[provider];
  if (!p) return undefined;
  const m = p.models[modelId];
  if (!m) return undefined;
  return { ...m, provider };
}

/**
 * Look up a model by its full "provider:model-id" string. A string with no
 * colon names no provider, so it finds nothing.
 */
export function getModelByString(modelString: string): CatalogModel | undefined {
  const { provider, modelId } = parseModelString(modelString);
  return getModel(provider, modelId);
}

/**
 * Find which provider in the catalog owns the given bare model id. Used to
 * suggest the qualified form when an input names a model without its provider.
 *
 * Returns null when the id isn't in any provider's catalog. O(1) via
 * the precomputed `idToProvider` map; duplicates surface as warnings
 * at module load.
 */
export function findProviderForModelId(modelId: string): string | null {
  return idToProvider.get(modelId) ?? null;
}

/**
 * List all models for a provider. Optionally filter by an allowlist.
 */
export function listModels(provider: string, allowedModelIds?: string[]): CatalogModel[] {
  const p = data[provider];
  if (!p) return [];
  const entries = Object.values(p.models);
  const models = entries.map((m) => ({ ...m, provider }));
  if (allowedModelIds && allowedModelIds.length > 0) {
    return models.filter((m) => allowedModelIds.includes(m.id));
  }
  return models;
}

/** List all provider IDs in the catalog. */
export function listProviders(): string[] {
  return Object.keys(data);
}

/** Get provider display name. */
export function getProviderName(provider: string): string {
  return data[provider]?.name ?? provider;
}

/**
 * Check whether a model string is valid for the given configured providers.
 * If a provider has a `models` allowlist, validates against it.
 */
export function isModelAllowed(
  modelString: string,
  configuredProviders: Record<string, { models?: string[] }>,
): boolean {
  const { provider, modelId } = parseModelString(modelString);
  const providerConfig = configuredProviders[provider];
  if (!providerConfig) return false;
  if (providerConfig.models && providerConfig.models.length > 0) {
    return providerConfig.models.includes(modelId);
  }
  return true;
}

/**
 * Get the list of available models for configured providers, respecting
 * allowlists. Deprecated models are excluded — this feeds the settings
 * model picker, and a model the upstream provider has shut down (e.g.
 * `openai:gpt-4-turbo`) must not be
 * re-selectable. `listModels` stays honest as "all models for a provider";
 * the "available to pick" filter lives here. Note this does not retroactively
 * fix a slot already pointing at a deprecated model — that override must be
 * repointed in workspace/tenant config separately.
 */
/**
 * Can this model serve a chat turn?
 *
 * Derived from the catalog rather than listed by hand, because the catalog is
 * synced and a hand-maintained set goes stale on the next sync — two others in
 * this area already have.
 *
 * The two halves answer different questions, and only one of them currently
 * excludes anything.
 *
 * **Text in and out** is the product requirement: this platform is text-only.
 * On its own it does not remove embeddings — the catalog records those as text
 * in, text out, because a vector is not a modality it distinguishes.
 *
 * **Tool calling** is what actually separates an embedding or an image model
 * from a chat model: every turn here hands the model a tool surface, so one
 * that cannot call a tool cannot serve a slot, and no chat model lacks it.
 *
 * Tool calling alone would exclude the same set today, so the modality check is
 * kept for the case it is the only guard against — a tool-calling model that
 * emits audio or images rather than text, which is the direction omni models
 * are heading. It states the requirement rather than relying on a proxy that
 * happens to coincide with it.
 */
function isChatCapable(model: CatalogModel): boolean {
  return (
    model.modalities.input.includes("text") &&
    model.modalities.output.includes("text") &&
    model.capabilities.toolCall
  );
}

/**
 * Does org policy permit this model?
 *
 * Takes an already-qualified `provider:id` — this module cannot normalize one
 * itself, because the resolver that does lives downstream of it.
 *
 * Unset and empty both mean permissive. An empty array is the same statement
 * as no array: an org that has selected nothing has not thereby forbidden
 * everything, and treating it as a total ban would take a deployment offline
 * on a mis-click.
 */
export function isModelInPolicy(qualifiedModel: string, allowed?: string[]): boolean {
  if (!allowed || allowed.length === 0) return true;
  return allowed.includes(qualifiedModel);
}

/**
 * The models a deployment will offer for selection.
 *
 * Filtered, not flagged — and only here. `listModels` and `getModelByString`
 * still return everything, so a past turn on a since-excluded model still
 * resolves for cost reconstruction. Same split `deprecated` already uses.
 */
export function getAvailableModels(
  configuredProviders: Record<string, { models?: string[] }>,
  allowed?: string[],
): Record<string, CatalogModel[]> {
  const result: Record<string, CatalogModel[]> = {};
  for (const [provider, config] of Object.entries(configuredProviders)) {
    result[provider] = listModels(provider, config.models).filter(
      (m) => !m.deprecated && isChatCapable(m) && isModelInPolicy(`${provider}:${m.id}`, allowed),
    );
  }
  return result;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Split `provider:model`. A string with no colon has an empty provider, which
 * no catalog entry or dialect matches.
 */
function parseModelString(modelString: string): { provider: string; modelId: string } {
  const idx = modelString.indexOf(":");
  if (idx === -1) return { provider: "", modelId: modelString };
  return { provider: modelString.slice(0, idx), modelId: modelString.slice(idx + 1) };
}

/** Extract the provider name from a model string: empty when it has no `:`. */
export function getProviderFromModel(modelString: string): string {
  return parseModelString(modelString).provider;
}

// ============================================================================
// Reasoning
//
// Each model's `reasoning` entry is a fact recorded in the catalog. These
// lookups read it in the shapes the engine's builders take; how a requested
// effort becomes provider options stays in the engine. Each keys on the bare
// model id and reads its own provider's models, whatever provider the string
// names (only `supportsEnabledThinking` reads the provider).
// ============================================================================

/**
 * A model's reasoning entry, or its provider's default when it has none or is
 * unmeasured.
 */
function reasoningOf(provider: string, modelId: string): Reasoning | undefined {
  const p = data[provider];
  const own = p?.models[modelId]?.reasoning;
  return own && own.control !== "unmeasured" ? own : p?.defaultReasoning;
}

/** Reasoning models of `provider` with no reasoning entry at all, sorted. */
function unclassifiedReasoningModels(provider: string): string[] {
  return Object.values(data[provider]?.models ?? {})
    .filter((m) => m.capabilities.reasoning && !m.reasoning)
    .map((m) => m.id)
    .sort();
}

/** Models of `provider` whose own entry is one of `controls`. */
function modelIdsWith(provider: string, controls: Reasoning["control"][]): string[] {
  return Object.values(data[provider]?.models ?? {})
    .filter((m) => m.reasoning && controls.includes(m.reasoning.control))
    .map((m) => m.id);
}

/**
 * Whether the model accepts Anthropic's `thinking.type=enabled` shape.
 * Adaptive-only models reject it with `"thinking.type.enabled" is not
 * supported for this model. Use "thinking.type.adaptive" and
 * "output_config.effort" to control thinking behavior.` — the engine
 * translates the platform's `enabled` mode to that shape on the fly when
 * this returns false. Non-Anthropic providers always return true — the split
 * is an Anthropic-specific one, and the other providers' dialects are selected
 * elsewhere in `buildThinkingProviderOptions`.
 */
export function supportsEnabledThinking(modelString: string): boolean {
  const { provider, modelId } = parseModelString(modelString);
  if (provider !== "anthropic") return true;
  return reasoningOf("anthropic", modelId)?.control !== "adaptive";
}

/**
 * How a Google model accepts a reasoning instruction. The two dialects do not
 * overlap: Gemini 3 takes `thinkingConfig.thinkingLevel`, and the 2.5 line
 * takes `thinkingConfig.thinkingBudget` and rejects a level outright.
 */
export type GoogleThinkingSupport =
  | { dialect: "level"; levels: ReadonlySet<GoogleThinkingLevel> }
  | { dialect: "budget"; min: number; max: number; canDisable: boolean };

function toGoogleSupport(r: Reasoning | undefined): GoogleThinkingSupport | undefined {
  if (r?.control === "level") {
    return { dialect: "level", levels: new Set(r.levels as GoogleThinkingLevel[]) };
  }
  // The catalog build refuses a Google budget without all three.
  if (r?.control === "budget" && r.min !== undefined && r.max !== undefined) {
    return { dialect: "budget", min: r.min, max: r.max, canDisable: r.canDisable ?? false };
  }
  return undefined;
}

/** Each lookup's answers, built once from the catalog so a call allocates nothing. */
function answers<T>(provider: string, toAnswer: (r: Reasoning | undefined) => T) {
  const byId = new Map<string, T>();
  for (const id of Object.keys(data[provider]?.models ?? {})) {
    byId.set(id, toAnswer(reasoningOf(provider, id)));
  }
  const fallback = toAnswer(data[provider]?.defaultReasoning);
  return (modelString: string): T => {
    const { modelId } = parseModelString(modelString);
    return byId.has(modelId) ? (byId.get(modelId) as T) : fallback;
  };
}

/** An effort entry's tiers; a `fixed` model reasons and takes none. */
function toEfforts<E extends string>(r: Reasoning | undefined): ReadonlySet<E> | undefined {
  if (r?.control === "effort") return new Set(r.efforts as E[]);
  if (r?.control === "fixed") return new Set();
  return undefined;
}

const googleSupport = answers("google", toGoogleSupport);
const openaiEfforts = answers(
  "openai",
  (r) => toEfforts<OpenAIWireEffort>(r) ?? new Set<OpenAIWireEffort>(OPENAI_EFFORTS),
);
const xaiEfforts = answers("xai", (r) => toEfforts<XAIWireEffort>(r));
const greenptEfforts = answers("greenpt", (r) => toEfforts<GreenptWireEffort>(r));

/** The Google model ids with a recorded dialect. Exposed so tests can check each one is real. */
export function googleThinkingModelIds(): string[] {
  return modelIdsWith("google", ["level", "budget"]);
}

/**
 * How this Google model accepts a reasoning instruction, or `undefined` when
 * Google publishes no answer — in which case the engine sends nothing.
 */
export function googleThinkingSupport(modelString: string): GoogleThinkingSupport | undefined {
  return googleSupport(modelString);
}

/**
 * Catalog OpenAI reasoning models with no reasoning entry. The catalog build
 * refuses one, because the provider default would silently hand it the full
 * ladder; an `unmeasured` entry is a decision, and is not listed.
 */
export function openaiUnmeasuredReasoningModels(): string[] {
  return unclassifiedReasoningModels("openai");
}

/** The model ids with a restricted ladder. Exposed so tests can check each is real. */
export function openaiRestrictedEffortModelIds(): string[] {
  return modelIdsWith("openai", ["effort"]).filter((id) => {
    const tiers = openaiEfforts(id);
    return OPENAI_EFFORTS.some((e) => !tiers.has(e));
  });
}

/**
 * Which effort tiers this OpenAI model accepts. Keyed on the bare model id; a
 * model with no entry, or an unmeasured one, gets the provider default, the
 * full ladder.
 *
 * OpenAI only — Nebius has its own builder and consults no entry, because it
 * accepts all three tiers on every catalog model (measured) and its catalog is
 * curated and probe-verified rather than synced wholesale.
 */
export function openaiSupportedEfforts(modelString: string): ReadonlySet<OpenAIWireEffort> {
  return openaiEfforts(modelString);
}

/** Catalog xAI reasoning models with no reasoning entry; the catalog build refuses one. */
export function xaiUnmeasuredReasoningModels(): string[] {
  return unclassifiedReasoningModels("xai");
}

/** The xAI model ids with a measured entry. Exposed so tests can check each one is real. */
export function xaiEffortModelIds(): string[] {
  return modelIdsWith("xai", ["effort", "fixed"]);
}

/**
 * Which effort tiers this xAI model accepts, or `undefined` when there is no
 * measured answer — in which case the engine sends nothing. An empty set means
 * the model reasons but takes no tier (`fixed`), and the engine sends nothing
 * for it too.
 */
export function xaiSupportedEfforts(modelString: string): ReadonlySet<XAIWireEffort> | undefined {
  return xaiEfforts(modelString);
}

/** Catalog GreenPT reasoning models with no reasoning entry; the catalog build refuses one. */
export function greenptUnmeasuredReasoningModels(): string[] {
  return unclassifiedReasoningModels("greenpt");
}

/** The GreenPT model ids with a measured entry. Exposed so tests can check each one is real. */
export function greenptEffortModelIds(): string[] {
  return modelIdsWith("greenpt", ["effort", "fixed"]);
}

/**
 * Which effort tiers this GreenPT model accepts, or `undefined` when there is
 * no measured answer — in which case the engine sends nothing.
 */
export function greenptSupportedEfforts(
  modelString: string,
): ReadonlySet<GreenptWireEffort> | undefined {
  return greenptEfforts(modelString);
}
