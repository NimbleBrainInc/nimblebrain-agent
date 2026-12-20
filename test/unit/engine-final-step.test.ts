import { beforeAll, describe, expect, it } from "bun:test";
import type { LanguageModelV4Message, LanguageModelV4Prompt } from "@ai-sdk/provider";
import { StaticToolRouter } from "../../src/adapters/static-router.ts";
import { textContent } from "../../src/engine/content-helpers.ts";
import { AgentEngine } from "../../src/engine/engine.ts";
import type { EngineConfig, ToolResult, ToolSchema } from "../../src/engine/types.ts";
import { PROVIDERS } from "../../src/model/resolve.ts";
import { createMockModel, type MockModelResponse } from "../helpers/mock-model.ts";
import {
  isToolResultCarrier,
  itemsOf,
  useProviderWire,
  wireUserAfterTool,
} from "../helpers/provider-wire.ts";

// On a run's final step the engine reminds the model to answer without more
// tools. Where the reminder goes must be a message order every provider takes:
// some Chat Completions APIs refuse a user message right after a tool message.

const REMINDER = "<system-reminder>This is your final step.";

const baseConfig: EngineConfig = {
  model: "test-model",
  maxIterations: 25,
  maxInputTokens: 500_000,
  maxOutputTokens: 16_384,
};

const noop: ToolSchema = { name: "test__noop", description: "No-op", inputSchema: {} };

const go: LanguageModelV4Message[] = [{ role: "user", content: [{ type: "text", text: "Go" }] }];

/** Run the engine, recording the prompt of every model call. */
async function capture(opts: {
  respond: (call: number) => MockModelResponse;
  tools?: ToolSchema[];
  handler?: () => ToolResult;
  config?: Partial<EngineConfig>;
  messages?: LanguageModelV4Message[];
}): Promise<LanguageModelV4Prompt[]> {
  const prompts: LanguageModelV4Prompt[] = [];
  const model = createMockModel((callOpts) => {
    prompts.push(callOpts.prompt);
    return opts.respond(prompts.length);
  });
  const tools = opts.tools ?? [noop];
  const engine = new AgentEngine(
    model,
    new StaticToolRouter(
      tools,
      opts.handler ?? ((): ToolResult => ({ content: textContent("ok"), isError: false })),
    ),
    { emit() {} },
  );
  await engine.run(
    { ...baseConfig, ...opts.config },
    "You are helpful.",
    opts.messages ?? go,
    tools,
  );
  return prompts;
}

/** A model that calls `test__noop` `perCall` times on every call. */
const alwaysCallsTools =
  (perCall = 1) =>
  (n: number): MockModelResponse => ({
    content: Array.from({ length: perCall }, (_, i) => ({
      type: "tool-call" as const,
      toolCallId: `c${n}_${i}`,
      toolName: "test__noop",
      input: JSON.stringify({ n, i }),
    })),
  });

const answers = (): MockModelResponse => ({ content: [{ type: "text", text: "done" }] });

/** The index of a user message directly after a tool message, or -1. */
const userAfterTool = (prompt: LanguageModelV4Prompt) =>
  prompt.findIndex((m, i) => m.role === "user" && prompt[i - 1]?.role === "tool");

/** The text values of the tool results in a tool message. */
function toolResultValues(message: LanguageModelV4Message | undefined): string[] {
  if (message?.role !== "tool") return [];
  return message.content.map((p) =>
    p.type === "tool-result" && (p.output.type === "text" || p.output.type === "error-text")
      ? p.output.value
      : "",
  );
}

describe("a run offered no tools", () => {
  it("is one plain call: its prompt carries no final-step reminder", async () => {
    const prompts = await capture({
      respond: () => ({ content: [{ type: "text", text: "A Title" }] }),
      tools: [],
      config: { maxIterations: 1 },
      messages: [{ role: "user", content: [{ type: "text", text: "transcript" }] }],
    });
    expect(prompts).toHaveLength(1);
    const prompt = prompts[0] ?? [];
    expect(prompt.map((m) => m.role)).toEqual(["system", "user"]);
    expect(JSON.stringify(prompt)).not.toContain("final step");
    expect(prompt.at(-1)?.content).toEqual([{ type: "text", text: "transcript" }]);
  });

  it("with tools to promote still gets the reminder", async () => {
    const prompts = await capture({
      respond: answers,
      tools: [],
      config: {
        maxIterations: 1,
        toolPromotion: { isToolEligible: () => true, registerControls: () => () => {} },
      },
    });
    expect(JSON.stringify(prompts[0])).toContain(REMINDER);
  });
});

describe("the final-step reminder", () => {
  it("rides the last tool result after a tool message, never a user message after it", async () => {
    const prompts = await capture({
      respond: alwaysCallsTools(2),
      config: { maxIterations: 2 },
    });
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) expect(userAfterTool(prompt)).toBe(-1);

    const final = prompts[1] ?? [];
    expect(final.at(-1)?.role).toBe("tool");
    const values = toolResultValues(final.at(-1));
    // Only the last result carries it, after the tool's own text.
    expect(values[0]).toBe("ok");
    expect(values[1]?.startsWith(`ok\n\n${REMINDER}`)).toBe(true);
    expect(JSON.stringify(prompts[0])).not.toContain("final step");
  });

  it("rides an error result the same way", async () => {
    const prompts = await capture({
      respond: alwaysCallsTools(),
      handler: () => ({ content: textContent("boom"), isError: true }),
      config: { maxIterations: 2 },
    });
    const last = prompts[1]?.at(-1);
    expect(last?.role).toBe("tool");
    const part = last?.role === "tool" ? last.content[0] : undefined;
    expect(part?.type === "tool-result" && part.output.type).toBe("error-text");
    expect(toolResultValues(last)[0]?.startsWith(`boom\n\n${REMINDER}`)).toBe(true);
  });

  it("does not leak into a later call: it goes on a copy, never on the run's history", async () => {
    // The run-wide input cap marks call 2 as the last likely call (spent 4,000
    // plus twice that call's 4,000 passes 10,000), but call 2 reports only 100
    // input tokens, so call 3 is neither final nor stopped.
    const prompts = await capture({
      respond: (n) =>
        n === 3
          ? answers()
          : {
              content: [
                { type: "tool-call", toolCallId: `c${n}`, toolName: "test__noop", input: "{}" },
              ],
              inputTokens: n === 1 ? 4_000 : 100,
            },
      config: { maxRunInputTokens: 10_000 },
    });
    expect(prompts).toHaveLength(3);
    expect(JSON.stringify(prompts[1])).toContain(REMINDER);
    expect(JSON.stringify(prompts[2])).not.toContain("final step");
  });

  it("merges into the user message when the first step is the last", async () => {
    const prompts = await capture({ respond: answers, config: { maxIterations: 1 } });
    const prompt = prompts[0] ?? [];
    expect(prompt.map((m) => m.role)).toEqual(["system", "user"]);
    const last = prompt.at(-1);
    expect(last?.role).toBe("user");
    const texts =
      last?.role === "user" ? last.content.map((p) => (p.type === "text" ? p.text : "")) : [];
    expect(texts).toHaveLength(2);
    expect(texts[0]).toBe("Go");
    expect(texts[1]?.startsWith(REMINDER)).toBe(true);
    const system = prompt[0];
    expect(system?.role === "system" && system.content).not.toContain("final step");
  });

  it("is a fresh user message after an assistant message", async () => {
    const prompts = await capture({
      respond: answers,
      config: { maxIterations: 1 },
      messages: [...go, { role: "assistant", content: [{ type: "text", text: "Working." }] }],
    });
    const prompt = prompts[0] ?? [];
    expect(prompt.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(JSON.stringify(prompt.at(-1))).toContain(REMINDER);
  });
});

/** A provider's context-overflow refusal, as the engine recognizes it. */
const overflow = () =>
  Object.assign(new Error("prompt is too long: 210000 tokens > 200000 maximum"), { status: 400 });

/**
 * A 2-step run whose final call overflows once and is retried. Answers every
 * prompt sent: the first step, the overflowed final call, and its retry.
 */
function captureOverflowRetry(): Promise<LanguageModelV4Prompt[]> {
  return capture({
    respond: (n) => {
      if (n === 2) throw overflow();
      return alwaysCallsTools(2)(n);
    },
    config: { maxIterations: 2, hooks: { transformContext: (messages) => messages } },
  });
}

describe("the final-step reminder on an overflow retry", () => {
  it("is in the retried prompt, in the last tool result", async () => {
    const prompts = await captureOverflowRetry();
    expect(prompts).toHaveLength(3);
    const [, overflowed, retried] = prompts;
    expect(JSON.stringify(overflowed)).toContain(REMINDER);
    const last = retried?.at(-1);
    expect(last?.role).toBe("tool");
    expect(toolResultValues(last).at(-1)?.startsWith(`ok\n\n${REMINDER}`)).toBe(true);
    expect(JSON.stringify(retried?.slice(0, -1))).not.toContain("final step");
    expect(userAfterTool(retried ?? [])).toBe(-1);
  });

  it("is not added to a retried step that is not final", async () => {
    let overflowed = false;
    const prompts = await capture({
      respond: () => {
        if (overflowed) return answers();
        overflowed = true;
        throw overflow();
      },
      config: { maxIterations: 5, hooks: { transformContext: (messages) => messages } },
    });
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts)).not.toContain("final step");
  });
});

// Every provider family, on its own adapter: the reminder lands where that
// provider's API takes it.
describe("the final-step reminder on every provider's wire", () => {
  const wireBody = useProviderWire();

  let afterTools: LanguageModelV4Prompt;
  let firstStep: LanguageModelV4Prompt;
  let retried: LanguageModelV4Prompt;
  beforeAll(async () => {
    afterTools =
      (await capture({ respond: alwaysCallsTools(), config: { maxIterations: 2 } }))[1] ?? [];
    firstStep = (await capture({ respond: answers, config: { maxIterations: 1 } }))[0] ?? [];
    retried = (await captureOverflowRetry())[2] ?? [];
  });

  it.each([...PROVIDERS])("%s: after tools, inside the last tool result", async (provider) => {
    const items = itemsOf(await wireBody(provider, afterTools));
    expect(items.length).toBeGreaterThan(0);
    const last = items.at(-1);
    expect(isToolResultCarrier(provider, last)).toBe(true);
    expect(JSON.stringify(last)).toContain("This is your final step.");
    expect(JSON.stringify(items.slice(0, -1))).not.toContain("final step");
    // Chat Completions: no user message directly after a tool message.
    expect(wireUserAfterTool(items)).toBe(-1);
  });

  it.each([...PROVIDERS])(
    "%s: on an overflow retry of the final step, inside the last tool result",
    async (provider) => {
      const items = itemsOf(await wireBody(provider, retried));
      const last = items.at(-1);
      expect(isToolResultCarrier(provider, last)).toBe(true);
      expect(JSON.stringify(last)).toContain("This is your final step.");
      expect(JSON.stringify(items.slice(0, -1))).not.toContain("final step");
      expect(wireUserAfterTool(items)).toBe(-1);
    },
  );

  it.each([...PROVIDERS])("%s: on a first step, in the one user message", async (provider) => {
    const items = itemsOf(await wireBody(provider, firstStep));
    const users = items.filter((m) => m.role === "user");
    expect(users).toHaveLength(1);
    expect(items.at(-1)).toBe(users[0]);
    expect(JSON.stringify(users[0])).toContain("Go");
    expect(JSON.stringify(users[0])).toContain("This is your final step.");
  });
});
