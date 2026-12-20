// ---------------------------------------------------------------------------
// nimblebrain-agent's contract: everything it takes and reports beyond ACP.
//
// One definition per message, in TypeBox, so the types the agent compiles
// against and the JSON Schema a host validates against are the same thing.
// `bun run emit:contract` writes `contract/v1/contract.json` from this file,
// and `test/unit/contract.test.ts` fails when the committed document differs.
//
// The agent announces CONTRACT_VERSION on its `initialize` response, under
// CONTRACT_META_KEY. A minor version adds: a new optional field, a new
// location. A major version removes or repurposes a field, and a host built
// for another major refuses the agent before any session opens.
//
// Every location below is input to whoever reads it. The agent checks the
// session options it is sent; a host checks the turn report it reads.
// ---------------------------------------------------------------------------

import { type Static, type TSchema, Type } from "@sinclair/typebox";
import type { ResolvedThinking, StopReason } from "../engine/types.ts";
import {
  INFRA_ERROR_META_KEY,
  MODEL_MESSAGE_ID_META_KEY,
  NON_ADVANCING_META_KEY,
  SKILL_ACTIVATED_META_KEY,
  SKILL_SUPPRESSION_META_KEY,
  TOOL_CALL_ID_META_KEY,
} from "../engine/types.ts";
import type { TokenUsage } from "../usage/types.ts";

/** The contract's version, announced on `initialize`. */
export const CONTRACT_VERSION = "1.1";

/** `_meta` key on the `initialize` response that carries {@link CONTRACT_VERSION}. */
export const CONTRACT_META_KEY = "nimblebrain-agent/contract";

/** `_meta` key on `session/new` that carries the session options. */
export const SESSION_META_KEY = "nimblebrain-agent/session";

/** `_meta` key on a `session/prompt` response that carries nimblebrain-agent's own stop reason. */
export const STOP_REASON_META_KEY = "nimblebrain-agent/stopReason";

/** `_meta` key on a `session/prompt` response, and in a failed one's error `data`: the turn's usage. */
export const USAGE_META_KEY = "nimblebrain-agent/usage";

/** In the `data` of a failed `session/prompt`: the model call that failed the turn. */
export const MODEL_ERROR_KEY = "nimblebrain-agent/modelError";

/** `_meta` key on the `agent_thought_chunk` that closes a reasoning block: its provider metadata. */
export const PROVIDER_METADATA_META_KEY = "ai.nimblebrain/provider-metadata";

const count = (description: string) => Type.Integer({ minimum: 0, description });

export const TokenUsageSchema = Type.Object(
  {
    inputTokens: count("Every input token of the call, cache reads and writes included."),
    outputTokens: count("Every output token of the call, reasoning included."),
    cacheReadTokens: Type.Optional(count("Input tokens the provider served from its cache.")),
    cacheWriteTokens: Type.Optional(count("Input tokens written to the provider's cache.")),
    reasoningTokens: Type.Optional(count("Output tokens spent on reasoning.")),
    cacheWrite1hTokens: Type.Optional(
      count("The share of cacheWriteTokens written with a 1-hour lifetime."),
    ),
  },
  { $id: "TokenUsage", description: "A model call's tokens, by kind." },
);

const ThinkingEffortSchema = Type.Union([
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("max"),
]);

const EffortSourceSchema = Type.Union(
  [Type.Literal("operator"), Type.Literal("mode"), Type.Literal("platform")],
  { description: "Where the depth came from." },
);

export const ThinkingSchema = Type.Union(
  [
    Type.Object({ mode: Type.Literal("off") }),
    Type.Object({ mode: Type.Literal("adaptive") }),
    Type.Object({
      mode: Type.Literal("effort"),
      effort: ThinkingEffortSchema,
      source: EffortSourceSchema,
    }),
    Type.Object({
      mode: Type.Literal("enabled"),
      budgetTokens: count("The reasoning budget, for providers that meter thinking in tokens."),
      effort: ThinkingEffortSchema,
      source: EffortSourceSchema,
    }),
  ],
  { $id: "Thinking", description: "How the session's model reasons." },
);

export const SessionOptionsSchema = Type.Object(
  {
    history: Type.Optional(
      Type.String({
        description:
          'Prior messages, oldest first: JSON of AI SDK messages, with a file part\'s bytes as `{ "__nb_agent_bytes": <base64> }`.',
      }),
    ),
    model: Type.Optional(Type.String({ minLength: 1, description: '"provider:model".' })),
    maxIterations: Type.Optional(Type.Integer({ minimum: 1 })),
    maxInputTokens: Type.Optional(Type.Integer({ minimum: 1 })),
    maxOutputTokens: Type.Optional(Type.Integer({ minimum: 1 })),
    runTokenGrant: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          "The input and output tokens every model call of the session may spend, summed, its summaries included. The host enforces the grant; the agent clamps a call's output to what is left, reminds the model on the call before the one the grant could not pay for, and ends the turn with stop reason `spend_limit` before passing it. Absent means no grant.",
      }),
    ),
    thinking: Type.Optional(ThinkingSchema),
    compaction: Type.Optional(
      Type.Union(
        [Type.Literal(false), Type.Object({ model: Type.Optional(Type.String({ minLength: 1 })) })],
        {
          description:
            "The mid-turn fold: false turns it off; an object turns it on, written by `model` (the session's model when absent).",
        },
      ),
    ),
  },
  {
    $id: "SessionOptions",
    description:
      "On `session/new`, every field optional: what a client leaves out comes from the agent's defaults. A field this version does not name is ignored, so a newer host can send one.",
  },
);

export const StopReasonSchema = Type.Union(
  [
    Type.Literal("complete"),
    Type.Literal("max_iterations"),
    Type.Literal("max_input_tokens"),
    Type.Literal("spend_limit"),
    Type.Literal("length"),
    Type.Literal("content_filter"),
    Type.Literal("error"),
    Type.Literal("other"),
    Type.Literal("cancelled"),
  ],
  { $id: "StopReason", description: "nimblebrain-agent's own stop reason, finer than ACP's." },
);

export const ModelCallUsageSchema = Type.Object(
  {
    model: Type.String({ minLength: 1, description: '"provider:model".' }),
    purpose: Type.Union([Type.Literal("turn"), Type.Literal("summary")], {
      description: "A loop iteration, or a summary written by a mid-turn fold.",
    }),
    usage: Type.Ref("TokenUsage"),
    llmMs: Type.Number({
      minimum: 0,
      description: "The call's wall time in milliseconds, its retries included.",
    }),
  },
  { $id: "ModelCallUsage", description: "One model call of a turn." },
);

export const TurnUsageSchema = Type.Object(
  {
    calls: Type.Array(Type.Ref("ModelCallUsage"), {
      description:
        "Every model call of the turn, in the order they finished. A cancelled turn lists the calls that finished before the cancel.",
    }),
    total: Type.Ref("TokenUsage"),
  },
  { $id: "TurnUsage", description: "Under USAGE_META_KEY." },
);

export const ModelCallFailureSchema = Type.Object(
  {
    status: Type.Integer({ description: "The model call's HTTP status." }),
    reason: Type.Optional(Type.String({ description: "The provider's reason, credentials cut." })),
    kind: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "What the failure is, in one form for every provider. \"auth\": the endpoint the call went to refused its credential, whatever status it answered with (a 401, Gemini's 400 `API_KEY_INVALID`, xAI's 400 `Incorrect API key`). Absent when the agent does not classify the failure. A host reads a kind it does not know as absent.",
      }),
    ),
  },
  { $id: "ModelCallFailure", description: "Under MODEL_ERROR_KEY." },
);

export const PromptResponseMetaSchema = Type.Object(
  {
    [STOP_REASON_META_KEY]: Type.Ref("StopReason"),
    [USAGE_META_KEY]: Type.Ref("TurnUsage"),
  },
  { $id: "PromptResponseMeta", description: "`_meta` on a `session/prompt` response." },
);

export const PromptErrorDataSchema = Type.Object(
  {
    [MODEL_ERROR_KEY]: Type.Optional(Type.Ref("ModelCallFailure")),
    [USAGE_META_KEY]: Type.Optional(Type.Ref("TurnUsage")),
  },
  {
    $id: "PromptErrorData",
    description:
      "`data` of a failed `session/prompt`: the failing model call when a model call failed the turn, and the usage of the calls before it.",
  },
);

export const ToolCallMetaSchema = Type.Object(
  {
    [TOOL_CALL_ID_META_KEY]: Type.String({
      minLength: 1,
      description:
        "The tool-use id the model gave the call. A label: a host may record the call under it, and it grants nothing.",
    }),
    [MODEL_MESSAGE_ID_META_KEY]: Type.String({
      minLength: 1,
      description:
        "An opaque id shared by every call one model message made, and different for every other message.",
    }),
  },
  { $id: "ToolCallMeta", description: "`_meta` on every `tools/call` the agent sends." },
);

export const ThoughtCloseMetaSchema = Type.Object(
  {
    [PROVIDER_METADATA_META_KEY]: Type.Record(
      Type.String(),
      Type.Record(Type.String(), Type.Unknown()),
      {
        description: "The reasoning block's metadata keyed by provider, as the provider sent it.",
      },
    ),
  },
  {
    $id: "ThoughtCloseMeta",
    description:
      "`_meta` on the empty `agent_thought_chunk` that closes a reasoning block with provider metadata. Sent after the block's last delta, only for a block that has metadata.",
  },
);

export const ToolResultMetaSchema = Type.Object(
  {
    [SKILL_ACTIVATED_META_KEY]: Type.Optional(
      Type.Object(
        {
          skillName: Type.String({ minLength: 1 }),
          scope: Type.Optional(Type.String()),
          tokens: Type.Optional(count("The skill body's size in tokens.")),
        },
        { description: "The result delivered a skill's body: the loop does not deliver it again." },
      ),
    ),
    [SKILL_SUPPRESSION_META_KEY]: Type.Optional(
      Type.Object(
        { skillName: Type.String({ minLength: 1 }), suppressed: Type.Optional(Type.Boolean()) },
        { description: "The result turned a skill's always-on guidance off or on." },
      ),
    ),
    [NON_ADVANCING_META_KEY]: Type.Optional(
      Type.Boolean({
        description: "true: the call made no progress, so its repeat is not a loop.",
      }),
    ),
    [INFRA_ERROR_META_KEY]: Type.Optional(
      Type.Boolean({ description: "true: the call failed in transport, not in the tool." }),
    ),
  },
  {
    $id: "ToolResultMeta",
    description:
      "`_meta` a host may set on a tool result it answers. The agent reads each key it knows and ignores the rest; a host strips them from anything a connector returns, because only the host may set them.",
  },
);

/** Where each message travels, for a host author reading the document. */
const LOCATIONS = [
  {
    schema: "SessionOptions",
    from: "host",
    on: "session/new",
    at: `_meta["${SESSION_META_KEY}"]`,
  },
  {
    schema: "PromptResponseMeta",
    from: "agent",
    on: "session/prompt response",
    at: "_meta",
  },
  {
    schema: "PromptErrorData",
    from: "agent",
    on: "session/prompt error",
    at: "data",
  },
  { schema: "ToolCallMeta", from: "agent", on: "tools/call (MCP)", at: "params._meta" },
  {
    schema: "ThoughtCloseMeta",
    from: "agent",
    on: "session/update agent_thought_chunk",
    at: "_meta",
  },
  { schema: "ToolResultMeta", from: "host", on: "tools/call result (MCP)", at: "_meta" },
] as const;

const DEFS: TSchema[] = [
  TokenUsageSchema,
  ThinkingSchema,
  SessionOptionsSchema,
  StopReasonSchema,
  ModelCallUsageSchema,
  TurnUsageSchema,
  ModelCallFailureSchema,
  PromptResponseMetaSchema,
  PromptErrorDataSchema,
  ToolCallMetaSchema,
  ThoughtCloseMetaSchema,
  ToolResultMetaSchema,
];

/**
 * The contract as one JSON Schema document. Each definition sits in `$defs`
 * under its `$id`, and every use of one elsewhere (a `Type.Ref` or an
 * embedded schema) becomes a `$ref` to it, so each shape is written once.
 */
export function contractDocument(): Record<string, unknown> {
  const names = new Set(DEFS.map((d) => d.$id as string));
  // The definition a node stands for: an embedded schema by its `$id`, a `Type.Ref` by its target.
  const definitionOf = (obj: Record<string, unknown>, top: boolean): string | undefined => {
    const name = !top && typeof obj.$id === "string" ? obj.$id : obj.$ref;
    return typeof name === "string" && names.has(name) ? name : undefined;
  };
  const walk = (node: unknown, top: boolean): unknown => {
    if (Array.isArray(node)) return node.map((n) => walk(n, false));
    if (!node || typeof node !== "object") return node;
    const obj = node as Record<string, unknown>;
    const name = definitionOf(obj, top);
    if (name) return { $ref: `#/$defs/${name}` };
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) if (!(top && k === "$id")) out[k] = walk(v, false);
    return out;
  };
  const defs: Record<string, unknown> = {};
  for (const schema of DEFS) {
    defs[schema.$id as string] = walk(JSON.parse(JSON.stringify(schema)), true);
  }
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `urn:nimblebrain-agent:contract:v${CONTRACT_VERSION.split(".")[0]}`,
    title: "nimblebrain-agent contract",
    description: `What nimblebrain-agent takes and reports beyond ACP. Announced on \`initialize\` under \`_meta["${CONTRACT_META_KEY}"]\`.`,
    version: CONTRACT_VERSION,
    locations: LOCATIONS,
    $defs: defs,
  };
}

// --- the agent's own types are the contract's ---------------------------------

/** `true` only when A and B are the same type. */
type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

export type SessionOptions = Static<typeof SessionOptionsSchema>;
export type ModelCallFailure = Static<typeof ModelCallFailureSchema>;

export interface ModelCallUsage {
  model: string;
  purpose: "turn" | "summary";
  usage: TokenUsage;
  llmMs: number;
}
export interface TurnUsage {
  calls: ModelCallUsage[];
  total: TokenUsage;
}

// A change to one of these types without its schema, or the other way round, fails the build.
export type ContractTypesMatch = [
  Assert<Equals<Static<typeof TokenUsageSchema>, TokenUsage>>,
  Assert<Equals<Static<typeof ThinkingSchema>, ResolvedThinking>>,
  Assert<Equals<Static<typeof StopReasonSchema>, StopReason>>,
  Assert<Equals<Omit<Static<typeof ModelCallUsageSchema>, "usage">, Omit<ModelCallUsage, "usage">>>,
];
