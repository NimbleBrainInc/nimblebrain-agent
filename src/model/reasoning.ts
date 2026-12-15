// ---------------------------------------------------------------------------
// How a model accepts a reasoning instruction: the `reasoning` field of a
// catalog model, and each provider's ladder.
//
// The field is a fact about the model, recorded in the catalog's curated
// source (`catalog-reasoning.json`) from measurement and the provider's docs.
// How a requested effort becomes provider options on the wire is mechanism, and
// stays code in the engine (`buildThinkingProviderOptions`).
// ---------------------------------------------------------------------------

import { type Static, Type } from "@sinclair/typebox";

const values = (description: string) =>
  Type.Array(Type.String({ minLength: 1 }), { minItems: 1, uniqueItems: true, description });

/**
 * One model's reasoning control. `control` names the dialect:
 *
 * - `effort`: a named tier from a set (`reasoning_effort` on OpenAI, xAI, GreenPT).
 * - `level`: a named level from a set (Gemini 3's `thinkingConfig.thinkingLevel`).
 * - `budget`: a token budget (Anthropic's `thinking.type=enabled`, Gemini 2.5's
 *   `thinkingConfig.thinkingBudget`), within `min`..`max` where the provider
 *   publishes a range, and switchable off when `canDisable`.
 * - `adaptive`: the model decides its own depth and takes an effort beside it
 *   (Anthropic's `thinking.type=adaptive` plus `output_config.effort`); it
 *   rejects a token budget.
 * - `fixed`: the model reasons but takes no reasoning parameter at all.
 * - `unmeasured`: the model reasons and nobody could measure what it takes;
 *   it gets the provider's `defaultReasoning`, or nothing.
 */
export const ReasoningSchema = Type.Union(
  [
    Type.Object(
      { control: Type.Literal("effort"), efforts: values("The tiers the model accepts.") },
      { additionalProperties: false },
    ),
    Type.Object(
      { control: Type.Literal("level"), levels: values("The levels the model accepts.") },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        control: Type.Literal("budget"),
        min: Type.Optional(Type.Integer({ minimum: 0, description: "Smallest budget, tokens." })),
        max: Type.Optional(Type.Integer({ minimum: 1, description: "Largest budget, tokens." })),
        canDisable: Type.Optional(
          Type.Boolean({ description: "Whether a zero budget turns reasoning off." }),
        ),
      },
      { additionalProperties: false },
    ),
    Type.Object({ control: Type.Literal("adaptive") }, { additionalProperties: false }),
    Type.Object({ control: Type.Literal("fixed") }, { additionalProperties: false }),
    Type.Object(
      {
        control: Type.Literal("unmeasured"),
        reason: Type.String({ minLength: 1, description: "Why it could not be measured." }),
      },
      { additionalProperties: false },
    ),
  ],
  { description: "How a model accepts a reasoning instruction." },
);

export type Reasoning = Static<typeof ReasoningSchema>;

/** Gemini 3's thinking-level ladder, ascending. */
export const GOOGLE_THINKING_LEVELS = ["minimal", "low", "medium", "high"] as const;
export type GoogleThinkingLevel = (typeof GOOGLE_THINKING_LEVELS)[number];

/** OpenAI's effort ladder as the platform can express it, ascending. */
export const OPENAI_EFFORTS = ["low", "medium", "high"] as const;
export type OpenAIEffort = (typeof OPENAI_EFFORTS)[number];

/**
 * Every tier OpenAI accepts on the wire. `minimal` sits below the ladder and is
 * deliberately not in OPENAI_EFFORTS: it is reachable only by a caller that
 * asks for it by name, never by stepping down from a requested depth.
 */
export type OpenAIWireEffort = OpenAIEffort | "minimal";

/** xAI's effort ladder as the platform can express it, ascending. */
export const XAI_EFFORTS = ["low", "medium", "high"] as const;
export type XAIEffort = (typeof XAI_EFFORTS)[number];

/**
 * Every tier xAI accepts on the wire. `none` sits below the ladder, the same
 * split as OpenAI's `minimal`. Unlike `minimal`, `none` suppresses reasoning
 * (`reasoning_tokens: 0`), so it is the only tier that can implement
 * `thinking: "off"`.
 */
export type XAIWireEffort = XAIEffort | "none";

/** GreenPT's effort ladder as the platform can express it, ascending. */
export const GREENPT_EFFORTS = ["low", "medium", "high"] as const;
export type GreenptEffort = (typeof GREENPT_EFFORTS)[number];

/**
 * Every tier GreenPT accepts on the wire. `none` and `minimal` sit below the
 * ladder; `none` suppresses reasoning, so it implements `thinking: "off"` where
 * a model takes it.
 */
export type GreenptWireEffort = GreenptEffort | "none" | "minimal";

/**
 * The dialects each provider's engine builder speaks, and the values it can
 * send. A `reasoning` entry outside them is a mistake the catalog build refuses:
 * the engine would have no way to say it. A provider absent here takes no
 * `reasoning` entries (Nebius accepts every tier on every model, and its
 * builder consults none).
 */
export const PROVIDER_DIALECTS: Record<
  string,
  { controls: readonly Reasoning["control"][]; values?: readonly string[] }
> = {
  anthropic: { controls: ["budget", "adaptive"] },
  google: { controls: ["level", "budget"], values: GOOGLE_THINKING_LEVELS },
  openai: { controls: ["effort", "unmeasured"], values: [...OPENAI_EFFORTS, "minimal"] },
  xai: { controls: ["effort", "fixed", "unmeasured"], values: [...XAI_EFFORTS, "none"] },
  greenpt: {
    controls: ["effort", "fixed", "unmeasured"],
    values: [...GREENPT_EFFORTS, "none", "minimal"],
  },
};

/**
 * Providers whose every reasoning-capable model must carry a `reasoning` entry.
 * Each is a provider where an unclassified model breaks or silently degrades:
 * Anthropic sends the budget shape to an adaptive-only model (a 400 on every
 * call); OpenAI hands it the full ladder, which a restricted model rejects; xAI
 * and GreenPT send it nothing, so it never reasons on request. Google is
 * partial by rule (an entry exists only where Google publishes the model's
 * support), so it is not here.
 */
export const REASONING_REQUIRED: ReadonlySet<string> = new Set([
  "anthropic",
  "openai",
  "xai",
  "greenpt",
]);
