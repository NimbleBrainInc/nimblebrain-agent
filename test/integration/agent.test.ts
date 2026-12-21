import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as acp from "@agentclientprotocol/sdk/unstable";
import type {
  LanguageModelV4,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import Ajv2020 from "ajv/dist/2020.js";
import { createAgent, UNANSWERED_TOOL_RESULTS_MARKER } from "../../src/acp/agent.ts";
import {
  CONTRACT_META_KEY,
  CONTRACT_VERSION,
  contractDocument,
} from "../../src/contract/schema.ts";
import {
  encodeMessages,
  MODEL_ERROR_KEY,
  PROVIDER_METADATA_META_KEY,
  SESSION_META_KEY,
  type SessionSettings,
  STOP_REASON_META_KEY,
  type TurnUsage,
  USAGE_META_KEY,
} from "../../src/acp/session-options.ts";
import { type ModelAccess, type ModelResolver, PROVIDERS } from "../../src/model/resolve.ts";
import { log } from "../../src/observability/log.ts";
import { type AcpStubMcp, acpStubMcp } from "../helpers/acp-stub-mcp.ts";
import { createEchoModel, type EchoModelResponse } from "../helpers/echo-model.ts";
import { itemsOf, useProviderWire, wireUserAfterTool } from "../helpers/provider-wire.ts";
import { type StubMcp, startStubMcp } from "../helpers/stub-mcp.ts";

// nimblebrain-agent as any ACP client sees it: a session, tools from the MCP servers the
// client names, streamed updates, and a stop reason. No host, no platform.

const DEFAULTS: SessionSettings = {
  model: "anthropic:claude-sonnet-4-6",
  system: "default system prompt",
  maxIterations: 5,
  maxInputTokens: 100_000,
  maxOutputTokens: 1_000,
};

let mcp: StubMcp | undefined;
afterEach(async () => {
  await mcp?.close();
  mcp = undefined;
});

/**
 * A model that records every prompt it is sent, answering from a script. When `usage` is
 * given, each call reports the next entry as the provider's usage, in call order.
 */
function recording(
  script: EchoModelResponse[],
  usage: LanguageModelV4Usage[] = [],
): {
  model: LanguageModelV4;
  prompts: LanguageModelV4Prompt[];
} {
  const prompts: LanguageModelV4Prompt[] = [];
  const echo = createEchoModel({ responses: script });
  const reported = [...usage];
  return {
    prompts,
    model: {
      ...echo,
      async doStream(options) {
        prompts.push(options.prompt);
        const result = await echo.doStream(options);
        const next = reported.shift();
        if (!next) return result;
        const stream = result.stream.pipeThrough(
          new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
            transform(part, controller) {
              controller.enqueue(part.type === "finish" ? { ...part, usage: next } : part);
            },
          }),
        );
        return { ...result, stream };
      },
      async doGenerate(options) {
        prompts.push(options.prompt);
        const result = await echo.doGenerate(options);
        const next = reported.shift();
        return next ? { ...result, usage: next } : result;
      },
    },
  };
}

/** A provider usage report, with Anthropic's cache-write TTL split under `raw` when given. */
function providerUsage(u: {
  noCache: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  output: number;
}): LanguageModelV4Usage {
  return {
    inputTokens: {
      total: u.noCache + u.cacheRead + u.cacheWrite,
      noCache: u.noCache,
      cacheRead: u.cacheRead,
      cacheWrite: u.cacheWrite,
    },
    outputTokens: { total: u.output, text: u.output, reasoning: undefined },
    ...(u.cacheWrite1h != null
      ? { raw: { cache_creation: { ephemeral_1h_input_tokens: u.cacheWrite1h } } }
      : {}),
  };
}

async function session(
  model: LanguageModelV4 | ModelResolver,
  meta?: Record<string, unknown>,
  onUpdate?: (u: acp.SessionUpdate) => void,
  overAcp?: AcpStubMcp,
  standard: { routes?: acp.SetProviderRequest[]; systemPrompt?: acp.SystemPrompt } = {},
) {
  const resolveModel = typeof model === "function" ? model : () => model;
  if (!overAcp) mcp ??= startStubMcp((input) => `order ${input.orderId} shipped`);
  const updates: acp.SessionUpdate[] = [];
  const app = acp
    .client({ name: "test" })
    .onNotification(acp.methods.client.session.update, (ctx) => {
      updates.push(ctx.params.update);
      onUpdate?.(ctx.params.update);
    });
  const connection = (overAcp ? overAcp.serve(app) : app).connect(
    createAgent({ resolveModel, defaults: DEFAULTS }),
  );
  const agent = connection.agent;
  const init = await agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
  });
  for (const route of standard.routes ?? []) {
    await agent.request(acp.methods.agent.providers.set, route);
  }
  const { sessionId } = await agent.request(acp.methods.agent.session.new, {
    ...(standard.systemPrompt ? { systemPrompt: standard.systemPrompt } : {}),
    cwd: "/",
    mcpServers: overAcp
      ? [overAcp.server]
      : [{ type: "http", name: "stub", url: mcp?.url ?? "", headers: [] }],
    ...(meta ? { _meta: meta } : {}),
  });
  const prompt = (text: string) =>
    agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text }],
    });
  return { agent, sessionId, prompt, updates, init, close: () => connection.close() };
}

const text = (updates: acp.SessionUpdate[]) =>
  updates
    .flatMap((u) =>
      u.sessionUpdate === "agent_message_chunk" && u.content.type === "text"
        ? [u.content.text]
        : [],
    )
    .join("");

describe("the agent over plain ACP", () => {
  test("runs on its defaults and calls a tool from the client's MCP server", async () => {
    const { model, prompts } = recording([
      { toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"8812"}' }] },
      { text: "Order 8812 shipped." },
    ]);
    const s = await session(model);
    const response = await s.prompt("Where is order 8812?");

    expect(response.stopReason).toBe("end_turn");
    expect(response._meta?.[STOP_REASON_META_KEY]).toBe("complete");
    expect(mcp?.calls).toEqual([{ orderId: "8812" }]);
    expect(text(s.updates).trim()).toBe("Order 8812 shipped.");
    expect(s.updates.some((u) => u.sessionUpdate === "tool_call")).toBe(true);
    expect(prompts[0]?.[0]).toMatchObject({ role: "system", content: "default system prompt" });
    s.close();
  });

  test("keeps the session's history across prompts", async () => {
    const { model, prompts } = recording([{ text: "first answer" }, { text: "second answer" }]);
    const s = await session(model);
    await s.prompt("one");
    await s.prompt("two");
    const seen = JSON.stringify(prompts.at(-1));
    expect(seen).toContain("one");
    expect(seen).toContain("first answer");
    expect(seen).toContain("two");
    s.close();
  });
});

describe("the agent with a host's session options", () => {
  test("takes the host's system prompt and history whole", async () => {
    const { model, prompts } = recording([{ text: "ok" }]);
    const s = await session(
      model,
      {
        [SESSION_META_KEY]: {
          history: encodeMessages([
            { role: "user", content: [{ type: "text", text: "earlier question" }] },
            { role: "assistant", content: [{ type: "text", text: "earlier answer" }] },
          ]),
        },
      },
      undefined,
      undefined,
      {
        systemPrompt: {
          mode: "override",
          content: [{ type: "text", text: "host system prompt" }],
        },
      },
    );
    await s.prompt("now");
    const [system, ...rest] = prompts[0] ?? [];
    expect(system).toMatchObject({ role: "system", content: "host system prompt" });
    expect(JSON.stringify(rest)).toContain("earlier answer");
    s.close();
  });
});

/** A long history: enough earlier exchanges to outgrow a small input budget. */
function longHistory(): string {
  const filler = "lorem ipsum dolor sit amet ".repeat(300);
  return encodeMessages(
    Array.from({ length: 12 }, (_, i) => [
      { role: "user" as const, content: [{ type: "text" as const, text: `q${i} ${filler}` }] },
      { role: "assistant" as const, content: [{ type: "text" as const, text: `a${i} ${filler}` }] },
    ]).flat(),
  );
}

const OVER_BUDGET = { maxInputTokens: 20_000, maxOutputTokens: 1_000 };

describe("the agent's usage report", () => {
  test("reports every model call of the turn, its cache-write TTL split, and their total", async () => {
    const { model } = recording(
      [
        {
          toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"8812"}' }],
        },
        { text: "Order 8812 shipped." },
      ],
      [
        providerUsage({
          noCache: 200,
          cacheRead: 300,
          cacheWrite: 500,
          cacheWrite1h: 400,
          output: 50,
        }),
        providerUsage({
          noCache: 100,
          cacheRead: 800,
          cacheWrite: 120,
          cacheWrite1h: 0,
          output: 30,
        }),
      ],
    );
    const s = await session(model);
    const response = await s.prompt("Where is order 8812?");
    const usage = response._meta?.[USAGE_META_KEY] as TurnUsage;

    expect(usage.calls).toEqual([
      {
        model: DEFAULTS.model,
        purpose: "turn",
        llmMs: expect.any(Number),
        usage: {
          inputTokens: 1_000,
          outputTokens: 50,
          cacheReadTokens: 300,
          cacheWriteTokens: 500,
          cacheWrite1hTokens: 400,
          reasoningTokens: 0,
        },
      },
      {
        model: DEFAULTS.model,
        purpose: "turn",
        llmMs: expect.any(Number),
        usage: {
          inputTokens: 1_020,
          outputTokens: 30,
          cacheReadTokens: 800,
          cacheWriteTokens: 120,
          cacheWrite1hTokens: 0,
          reasoningTokens: 0,
        },
      },
    ]);
    expect(usage.total).toEqual({
      inputTokens: 2_020,
      outputTokens: 80,
      cacheReadTokens: 1_100,
      cacheWriteTokens: 620,
      cacheWrite1hTokens: 400,
      reasoningTokens: 0,
    });
    expect(response.usage).toEqual({
      inputTokens: 2_020,
      outputTokens: 80,
      totalTokens: 2_100,
      cachedReadTokens: 1_100,
      cachedWriteTokens: 620,
    });
    s.close();
  });
});

describe("a turn that fails on a model call", () => {
  /** A model whose first call answers from `first` and whose second fails with `failure`. */
  function failingSecondCall(failure: () => Error): LanguageModelV4 {
    const { model } = recording(
      [
        {
          toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"8812"}' }],
        },
      ],
      [providerUsage({ noCache: 900, cacheRead: 0, cacheWrite: 0, output: 40 })],
    );
    let calls = 0;
    return {
      ...model,
      doStream: (options) => (++calls === 1 ? model.doStream(options) : Promise.reject(failure())),
    };
  }

  /** The AI SDK's error for a 429 whose body is not JSON, as a gateway's budget refusal is. */
  const gatewayRefusal = () =>
    Object.assign(new Error("Too Many Requests"), {
      name: "AI_APICallError",
      statusCode: 429,
      responseBody: "rate limit exceeded",
    });

  test("returns the call's status, the provider's reason and the turn's usage so far", async () => {
    const s = await session(failingSecondCall(gatewayRefusal));
    const failed = await s.prompt("Where is order 8812?").then(
      () => undefined,
      (err: unknown) => err,
    );
    s.close();

    expect(failed).toBeInstanceOf(acp.RequestError);
    const error = failed as acp.RequestError;
    expect(error.code).toBe(-32603);
    expect(error.message).toBe(
      "Internal error: model call failed with status 429: rate limit exceeded",
    );
    const data = error.data as Record<string, unknown>;
    expect(data[MODEL_ERROR_KEY]).toEqual({ status: 429, reason: "rate limit exceeded" });
    const usage = data[USAGE_META_KEY] as TurnUsage;
    expect(usage.calls).toHaveLength(1);
    expect(usage.total).toMatchObject({ inputTokens: 900, outputTokens: 40 });
  });

  test("never carries a credential the session holds, whatever the provider echoed", async () => {
    const echoed = () =>
      Object.assign(new Error("Unauthorized"), {
        name: "AI_APICallError",
        statusCode: 401,
        responseBody: '{"error":"bad token turn-jwt-secret-value"}',
      });
    const s = await session(failingSecondCall(echoed), undefined, undefined, undefined, {
      routes: [
        {
          providerId: "anthropic",
          apiType: "anthropic",
          baseUrl: "https://gateway.example/v1",
          headers: { Authorization: "Bearer turn-jwt-secret-value" },
        },
      ],
    });
    const failed = (await s
      .prompt("Where is order 8812?")
      .catch((err: unknown) => err)) as acp.RequestError;
    s.close();

    expect(JSON.stringify(failed.toErrorResponse())).not.toContain("turn-jwt-secret-value");
    expect((failed.data as Record<string, unknown>)[MODEL_ERROR_KEY]).toEqual({
      status: 401,
      reason: '{"error":"bad token [redacted]"}',
      kind: "auth",
    });
  });

  test("says why a failure that is not a model call failed, with the turn's usage", async () => {
    const s = await session(failingSecondCall(() => new Error("something else broke")));
    const failed = (await s
      .prompt("Where is order 8812?")
      .catch((err: unknown) => err)) as acp.RequestError;
    s.close();

    expect(failed.code).toBe(-32603);
    expect(failed.message).toBe("Internal error: something else broke");
    const data = failed.data as Record<string, unknown>;
    expect(data[MODEL_ERROR_KEY]).toBeUndefined();
    expect(data.details).toBeUndefined();
    expect((data[USAGE_META_KEY] as TurnUsage).calls).toHaveLength(1);
  });

  test("says why the turn's model could not be resolved, and ends the turn", async () => {
    let started = 0;
    let ended = 0;
    const warned = spyOn(log, "warn").mockImplementation(() => {});
    const connection = acp.client({ name: "test" }).connect(
      createAgent({
        resolveModel: () => {
          throw new Error('nimblebrain-agent has no provider "nowhere"');
        },
        defaults: DEFAULTS,
        lifecycle: {
          openSession: () => ({ release: () => {} }),
          turnStarted: () => started++,
          turnEnded: () => ended++,
        },
      }),
    );
    await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
    });
    const { sessionId } = await connection.agent.request(acp.methods.agent.session.new, {
      cwd: "/",
      mcpServers: [],
    });
    const prompt = () =>
      connection.agent
        .request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: "hi" }],
        })
        .then(
          (): acp.RequestError => {
            throw new Error("expected the turn to fail");
          },
          (err: unknown) => err as acp.RequestError,
        );
    const failed = await prompt();
    // The failed turn let go of the session: the next prompt fails the same way, not on a stale turn.
    const again = await prompt();
    connection.close();
    const logged = warned.mock.calls;
    warned.mockRestore();

    expect(failed).toBeInstanceOf(acp.RequestError);
    expect(failed.message).toBe('Internal error: nimblebrain-agent has no provider "nowhere"');
    expect(again.message).toBe(failed.message);
    expect([started, ended]).toEqual([2, 2]);
    expect(logged).toContainEqual([
      "[acp] turn failed",
      expect.objectContaining({ reason: failed.message }),
    ]);
  });

  test("never carries a credential in a failure that is not a model call", async () => {
    const s = await session(
      () => {
        throw new Error("could not reach the gateway with Bearer turn-jwt-secret-value");
      },
      undefined,
      undefined,
      undefined,
      {
        routes: [
          {
            providerId: "anthropic",
            apiType: "anthropic",
            baseUrl: "https://gateway.example/v1",
            headers: { Authorization: "Bearer turn-jwt-secret-value" },
          },
        ],
      },
    );
    const failed = (await s.prompt("hi").catch((err: unknown) => err)) as acp.RequestError;
    s.close();

    expect(JSON.stringify(failed.toErrorResponse())).not.toContain("turn-jwt-secret-value");
    expect(failed.message).toBe("Internal error: could not reach the gateway with [redacted]");
  });
});

describe("the agent's mid-turn fold", () => {
  const toolTurn = (): EchoModelResponse[] => [
    { toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"8812"}' }] },
    { text: "done" },
  ];

  test("is written by the session's compaction model and reported as a summary", async () => {
    const main = recording(toolTurn(), [
      providerUsage({
        noCache: 4_000,
        cacheRead: 0,
        cacheWrite: 1_000,
        cacheWrite1h: 1_000,
        output: 20,
      }),
      providerUsage({
        noCache: 3_000,
        cacheRead: 1_000,
        cacheWrite: 0,
        cacheWrite1h: 0,
        output: 10,
      }),
    ]);
    const summarizer = recording(
      [{ text: "summary of earlier exchanges" }],
      [providerUsage({ noCache: 9_000, cacheRead: 0, cacheWrite: 0, output: 300 })],
    );
    const resolved: string[] = [];
    const s = await session(
      (id) => {
        resolved.push(id);
        return id === "anthropic:claude-haiku-4-5" ? summarizer.model : main.model;
      },
      {
        [SESSION_META_KEY]: {
          ...OVER_BUDGET,
          history: longHistory(),
          compaction: { model: "anthropic:claude-haiku-4-5" },
        },
      },
    );
    const response = await s.prompt("Where is order 8812?");
    const usage = response._meta?.[USAGE_META_KEY] as TurnUsage;

    expect(resolved).toContain("anthropic:claude-haiku-4-5");
    expect(summarizer.prompts.length).toBeGreaterThan(0);
    expect(summarizer.prompts.length).toBe(1);
    expect(usage.calls.filter((c) => c.purpose === "summary")).toEqual([
      {
        model: "anthropic:claude-haiku-4-5",
        purpose: "summary",
        llmMs: expect.any(Number),
        usage: {
          inputTokens: 9_000,
          outputTokens: 300,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        },
      },
    ]);
    expect(usage.total).toEqual({
      inputTokens: 18_000,
      outputTokens: 330,
      cacheReadTokens: 1_000,
      cacheWriteTokens: 1_000,
      cacheWrite1hTokens: 1_000,
      reasoningTokens: 0,
    });
    expect(response.usage?.inputTokens).toBe(18_000);
    s.close();
  });

  test("never runs when the session turns compaction off", async () => {
    const main = recording(toolTurn());
    const s = await session(main.model, {
      [SESSION_META_KEY]: { ...OVER_BUDGET, history: longHistory(), compaction: false },
    });
    const response = await s.prompt("Where is order 8812?");
    const usage = response._meta?.[USAGE_META_KEY] as TurnUsage;

    expect(response.stopReason).toBe("end_turn");
    expect(usage.calls.every((c) => c.purpose === "turn")).toBe(true);
    expect(main.prompts.length).toBe(2);
    s.close();
  });
});

describe("the agent under a token budget", () => {
  const toolTurn = (): EchoModelResponse[] => [
    { toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"8812"}' }] },
    { text: "done" },
  ];
  const turnUsage = (input: number, output: number) =>
    providerUsage({ noCache: input, cacheRead: 0, cacheWrite: 0, output });

  test("ends the turn as spend_limit before a call that would pass the budget", async () => {
    // The first call spends 5,100 of 6,000; the second, projected at 5,000
    // input, does not fit what is left.
    const main = recording(toolTurn(), [turnUsage(5_000, 100), turnUsage(5_000, 100)]);
    const s = await session(main.model, { [SESSION_META_KEY]: { tokenBudget: 6_000 } });
    const response = await s.prompt("Where is order 8812?");

    expect(response._meta?.[STOP_REASON_META_KEY]).toBe("spend_limit");
    expect(main.prompts.length).toBe(1);
    s.close();
  });

  test("holds every turn of the session to one budget", async () => {
    // The first turn spends 3,100 of 3,300, so the second turn's call, however
    // small its prompt, has less than the least output a call is sent with.
    const main = recording(
      [{ text: "first" }, { text: "second" }],
      [turnUsage(3_000, 100), turnUsage(3_000, 100)],
    );
    const s = await session(main.model, { [SESSION_META_KEY]: { tokenBudget: 3_300 } });
    const first = await s.prompt("one");
    const second = await s.prompt("two");

    expect(first._meta?.[STOP_REASON_META_KEY]).toBe("complete");
    expect(second._meta?.[STOP_REASON_META_KEY]).toBe("spend_limit");
    expect(main.prompts.length).toBe(1);
    s.close();
  });

  // The fold's transcript is estimated at about 41,000 tokens.
  const foldSession = (
    main: ReturnType<typeof recording>,
    summarizer: ReturnType<typeof recording>,
    tokenBudget: number,
  ) =>
    session((id) => (id === "anthropic:claude-haiku-4-5" ? summarizer.model : main.model), {
      [SESSION_META_KEY]: {
        ...OVER_BUDGET,
        history: longHistory(),
        compaction: { model: "anthropic:claude-haiku-4-5" },
        tokenBudget,
      },
    });

  test("debits a mid-turn summary from the budget", async () => {
    // The first call spends 5,020 and the summary 50,300. Counting the summary,
    // 4,680 of the 60,000 budget is left, too little for the second call's
    // projected 5,000 input; without it, 54,980 would be.
    const main = recording(toolTurn(), [turnUsage(5_000, 20), turnUsage(3_000, 10)]);
    const summarizer = recording(
      [{ text: "summary of earlier exchanges" }],
      [turnUsage(50_000, 300)],
    );
    const s = await foldSession(main, summarizer, 60_000);
    const response = await s.prompt("Where is order 8812?");
    const usage = response._meta?.[USAGE_META_KEY] as TurnUsage;

    expect(summarizer.prompts.length).toBe(1);
    expect(usage.calls.map((c) => c.purpose)).toEqual(["turn", "summary"]);
    expect(response._meta?.[STOP_REASON_META_KEY]).toBe("spend_limit");
    expect(main.prompts.length).toBe(1);
    s.close();
  });

  test("never sends a summary the budget cannot pay for, and windows instead", async () => {
    // After the first call 39,980 of the 45,000 budget is left: less than the
    // fold's transcript, enough for the second call's projected 5,000 input.
    const main = recording(toolTurn(), [turnUsage(5_000, 20), turnUsage(3_000, 10)]);
    const summarizer = recording([{ text: "summary of earlier exchanges" }]);
    const s = await foldSession(main, summarizer, 45_000);
    const response = await s.prompt("Where is order 8812?");

    expect(summarizer.prompts.length).toBe(0);
    expect(response._meta?.[STOP_REASON_META_KEY]).toBe("complete");
    expect(main.prompts.length).toBe(2);
    s.close();
  });

  test("refuses a budget that is not a positive integer", async () => {
    const { model } = recording([{ text: "ok" }]);
    await expect(session(model, { [SESSION_META_KEY]: { tokenBudget: 0 } })).rejects.toThrow(
      /session option \/tokenBudget is invalid/,
    );
  });
});

describe("the agent's cancellation", () => {
  test("a cancel mid-tool ends the turn as cancelled", async () => {
    mcp = startStubMcp(() => "late");
    const { model } = recording([
      { toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"1"}' }] },
      { text: "never" },
    ]);
    let cancel: (() => void) | undefined;
    const s = await session(model, undefined, (u) => {
      if (u.sessionUpdate === "tool_call") cancel?.();
    });
    cancel = () =>
      void s.agent.notify(acp.methods.agent.session.cancel, { sessionId: s.sessionId });
    const response = await s.prompt("go");
    expect(response.stopReason).toBe("cancelled");
    s.close();
  });

  test("a cancelled turn reports the usage of the calls that finished before the cancel", async () => {
    mcp = startStubMcp(() => "late");
    const { model } = recording(
      [
        { toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"1"}' }] },
        { text: "never" },
      ],
      [providerUsage({ noCache: 900, cacheRead: 0, cacheWrite: 0, output: 40 })],
    );
    let cancel: (() => void) | undefined;
    const s = await session(model, undefined, (u) => {
      if (u.sessionUpdate === "tool_call") cancel?.();
    });
    cancel = () =>
      void s.agent.notify(acp.methods.agent.session.cancel, { sessionId: s.sessionId });
    const response = await s.prompt("go");
    s.close();

    expect(response.stopReason).toBe("cancelled");
    expect(response._meta?.[STOP_REASON_META_KEY]).toBe("cancelled");
    const usage = response._meta?.[USAGE_META_KEY] as TurnUsage;
    expect(usage.calls).toHaveLength(1);
    expect(usage.total).toMatchObject({ inputTokens: 900, outputTokens: 40 });
    expect(response.usage).toMatchObject({ inputTokens: 900, outputTokens: 40 });
  });
});

describe("a prompt after a turn that ended on its tool results", () => {
  const lookup = {
    toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"1"}' }],
  };
  /** The roles of a prompt's messages, in order. */
  const roles = (prompt: LanguageModelV4Prompt | undefined) => (prompt ?? []).map((m) => m.role);

  /** The second turn's prompt, after a first turn whose only step called a tool. */
  async function afterStepLimit(): Promise<LanguageModelV4Prompt> {
    const { model, prompts } = recording([lookup, { text: "answered" }]);
    const s = await session(model, { [SESSION_META_KEY]: { maxIterations: 1 } });
    const first = await s.prompt("one");
    expect(first._meta?.[STOP_REASON_META_KEY]).toBe("max_iterations");
    await s.prompt("two");
    s.close();
    return prompts[1] ?? [];
  }

  test("follows a marker that closes them, not the tool message itself", async () => {
    const prompt = await afterStepLimit();
    expect(roles(prompt)).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
    expect(prompt[4]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: UNANSWERED_TOOL_RESULTS_MARKER }],
    });
  });

  test("after a cancel while the model answers them, follows the marker", async () => {
    const { model: echo, prompts } = recording([lookup, { text: "answered" }]);
    let cancel: (() => void) | undefined;
    let calls = 0;
    // The call that would answer the tool results is cancelled before it returns.
    const model: LanguageModelV4 = {
      ...echo,
      async doStream(options) {
        if (++calls !== 2) return echo.doStream(options);
        cancel?.();
        await new Promise((resolve) => options.abortSignal?.addEventListener("abort", resolve));
        throw new DOMException("The operation was aborted.", "AbortError");
      },
    };
    const s = await session(model);
    cancel = () =>
      void s.agent.notify(acp.methods.agent.session.cancel, { sessionId: s.sessionId });
    expect((await s.prompt("one")).stopReason).toBe("cancelled");
    await s.prompt("two");
    s.close();
    expect(roles(prompts.at(-1))).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
    ]);
  });

  test("after a host's history that ends on tool results, follows the marker", async () => {
    const { model, prompts } = recording([{ text: "answered" }]);
    const s = await session(model, {
      [SESSION_META_KEY]: {
        history: encodeMessages([
          { role: "user", content: [{ type: "text", text: "earlier" }] },
          {
            role: "assistant",
            content: [{ type: "tool-call", toolCallId: "t0", toolName: "lookup_order", input: {} }],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "t0",
                toolName: "lookup_order",
                output: { type: "text", value: "shipped" },
              },
            ],
          },
        ]),
      },
    });
    await s.prompt("now");
    s.close();
    expect(roles(prompts[0])).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
  });

  test.each(["neither", "only B"])("fills missing results when %s arrived", async (received) => {
    const partial = received === "only B";
    const { model, prompts } = recording([{ text: "answered" }]);
    const calls = ["a", "b"].map((toolCallId) => ({
      type: "tool-call" as const,
      toolCallId,
      toolName: "lookup_order",
      input: {},
    }));
    const b = {
      type: "tool-result" as const,
      toolCallId: "b",
      toolName: "lookup_order",
      output: { type: "text" as const, value: "shipped" },
    };
    const history: LanguageModelV4Prompt = [
      { role: "user", content: [{ type: "text", text: "earlier" }] },
      { role: "assistant", content: calls },
    ];
    if (partial) history.push({ role: "tool", content: [b] });
    const s = await session(model, { [SESSION_META_KEY]: { history: encodeMessages(history) } });
    await s.prompt("now");
    s.close();

    const prompt = prompts[0];
    expect(roles(prompt)).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
    const missing = (toolCallId: string) => ({
      type: "tool-result",
      toolCallId,
      toolName: "lookup_order",
      output: { type: "error-text", value: expect.any(String) },
    });
    expect(prompt?.[3]).toMatchObject({
      role: "tool",
      content: partial ? [b, missing("a")] : [missing("a"), missing("b")],
    });
    expect(prompt?.[4]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: UNANSWERED_TOOL_RESULTS_MARKER }],
    });
    expect(mcp?.calls).toEqual([]);
  });

  test("after a turn that answered, gets no marker", async () => {
    const { model, prompts } = recording([lookup, { text: "first answer" }, { text: "second" }]);
    const s = await session(model);
    await s.prompt("one");
    await s.prompt("two");
    s.close();
    expect(JSON.stringify(prompts.at(-1))).not.toContain(UNANSWERED_TOOL_RESULTS_MARKER);
  });

  describe("on every provider's wire", () => {
    const wireBody = useProviderWire();
    let prompt: LanguageModelV4Prompt;
    beforeAll(async () => {
      prompt = await afterStepLimit();
    });

    test.each([...PROVIDERS])("%s: no user message directly after a tool message", async (p) => {
      const items = itemsOf(await wireBody(p, prompt));
      expect(items.length).toBeGreaterThan(0);
      expect(wireUserAfterTool(items)).toBe(-1);
      expect(JSON.stringify(items)).toContain(UNANSWERED_TOOL_RESULTS_MARKER);
    });
  });
});

describe("the agent with tools on the ACP connection", () => {
  test("advertises acp MCP servers and calls a tool on one over the connection", async () => {
    const { model } = recording([
      { toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"8812"}' }] },
      { text: "Order 8812 shipped." },
    ]);
    const overAcp = acpStubMcp((input) => `order ${input.orderId} shipped`);
    const s = await session(model, undefined, undefined, overAcp);
    expect(s.init.agentCapabilities?.mcpCapabilities).toMatchObject({ http: true, acp: true });

    const response = await s.prompt("Where is order 8812?");

    expect(response.stopReason).toBe("end_turn");
    expect(overAcp.calls).toEqual([{ orderId: "8812" }]);
    expect(text(s.updates).trim()).toBe("Order 8812 shipped.");
    s.close();
  });

  test("text the model writes before a tool call reaches the client before the call", async () => {
    const { model } = recording([
      {
        text: "Let me look that up.",
        toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"8812"}' }],
      },
      { text: "Order 8812 shipped." },
    ]);
    const seen: acp.SessionUpdate[] = [];
    let textAtCall = "";
    const overAcp = acpStubMcp((input) => {
      textAtCall = text(seen);
      return `order ${input.orderId} shipped`;
    });
    const s = await session(model, undefined, (u) => seen.push(u), overAcp);

    await s.prompt("Where is order 8812?");

    // A client that owns the conversation records a call's text on the message
    // that made the call, so the text must arrive before the call does.
    expect(textAtCall).toBe("Let me look that up.");
    s.close();
  });

  test("a signed reasoning block closes with its metadata after its deltas and before the call", async () => {
    const signature = { anthropic: { signature: "sig_1" } };
    const { model } = recording([
      {
        reasoning: "Look the order up.",
        reasoningProviderMetadata: signature,
        text: "Let me look that up.",
        toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"8812"}' }],
      },
      { text: "Order 8812 shipped." },
    ]);
    const seen: acp.SessionUpdate[] = [];
    let atCall: acp.SessionUpdate[] = [];
    const overAcp = acpStubMcp((input) => {
      atCall = [...seen];
      return `order ${input.orderId} shipped`;
    });
    const s = await session(model, undefined, (u) => seen.push(u), overAcp);

    await s.prompt("Where is order 8812?");

    const chunks = atCall.flatMap((u) =>
      (u.sessionUpdate === "agent_thought_chunk" || u.sessionUpdate === "agent_message_chunk") &&
      u.content.type === "text"
        ? [{ kind: u.sessionUpdate, text: u.content.text, messageId: u.messageId, meta: u._meta }]
        : [],
    );
    const closers = chunks.filter((c) => c.meta?.[PROVIDER_METADATA_META_KEY] !== undefined);
    expect(closers).toHaveLength(1);
    const closer = chunks.indexOf(closers[0] as (typeof chunks)[number]);
    // After every thought delta, before the message text, and on the client before the call.
    expect(chunks.slice(0, closer).every((c) => c.kind === "agent_thought_chunk")).toBe(true);
    expect(
      chunks
        .slice(0, closer)
        .map((c) => c.text)
        .join(""),
    ).toBe("Look the order up.");
    expect(chunks[closer]).toMatchObject({ kind: "agent_thought_chunk", text: "" });
    expect(chunks[closer]?.meta?.[PROVIDER_METADATA_META_KEY]).toEqual(signature);
    expect(chunks.slice(closer + 1).map((c) => c.kind)).toEqual(["agent_message_chunk"]);
    // Every chunk of one model message carries that message's id.
    const ids = new Set(chunks.map((c) => c.messageId));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toEqual(expect.any(String));
    const after = seen
      .slice(atCall.length)
      .flatMap((u) => (u.sessionUpdate === "agent_message_chunk" ? [u.messageId] : []));
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((id) => id && !ids.has(id))).toBe(true);
    s.close();
  });

  test("a reasoning block without provider metadata sends no closing chunk", async () => {
    const { model } = recording([{ reasoning: "Plain thought.", text: "Done." }]);
    const s = await session(model);

    await s.prompt("go");

    const thoughts = s.updates.filter((u) => u.sessionUpdate === "agent_thought_chunk");
    expect(thoughts.length).toBeGreaterThan(0);
    expect(thoughts.every((u) => u._meta?.[PROVIDER_METADATA_META_KEY] === undefined)).toBe(true);
    s.close();
  });

  test("a later prompt in the session replays reasoning with its provider metadata", async () => {
    const signature = { anthropic: { signature: "sig_1" } };
    const { model, prompts } = recording([
      { reasoning: "Think first.", reasoningProviderMetadata: signature, text: "First." },
      { text: "Second." },
    ]);
    const s = await session(model);

    await s.prompt("one");
    await s.prompt("two");

    const assistant = prompts[1]?.find((m) => m.role === "assistant");
    expect(assistant?.content[0]).toEqual({
      type: "reasoning",
      text: "Think first.",
      providerOptions: signature,
    });
    s.close();
  });

  test("a cancel mid-tool ends the turn as cancelled and cancels the client's call", async () => {
    const { model } = recording([
      { toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"1"}' }] },
      { text: "never" },
    ]);
    let cancel: (() => void) | undefined;
    // The call stays pending on the client, and the cancel goes out once the client has it.
    const overAcp = acpStubMcp(() => {
      cancel?.();
      return new Promise<string>(() => {});
    });
    const s = await session(model, undefined, undefined, overAcp);
    cancel = () =>
      void s.agent.notify(acp.methods.agent.session.cancel, { sessionId: s.sessionId });
    const response = await s.prompt("go");
    expect(response.stopReason).toBe("cancelled");
    expect(overAcp.calls).toEqual([{ orderId: "1" }]);
    expect(overAcp.cancelled).toHaveLength(1);
    s.close();
  });

  test("refuses an MCP server on a transport it does not take", async () => {
    const { model } = recording([{ text: "ok" }]);
    const connection = acp
      .client({ name: "test" })
      .connect(createAgent({ resolveModel: () => model, defaults: DEFAULTS }));
    await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
    });
    await expect(
      connection.agent.request(acp.methods.agent.session.new, {
        cwd: "/",
        mcpServers: [{ type: "sse", name: "old", url: "http://127.0.0.1:1/sse", headers: [] }],
      }),
    ).rejects.toThrow(/only http and acp are supported/);
    connection.close();
  });

  test("says why an MCP server it could not reach failed the session, without its credentials", async () => {
    const { model } = recording([{ text: "ok" }]);
    const connection = acp
      .client({ name: "test" })
      .connect(createAgent({ resolveModel: () => model, defaults: DEFAULTS }));
    await connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
    });
    // Port 1 refuses, so connecting to the server throws before the session opens.
    const failed = (await connection.agent
      .request(acp.methods.agent.session.new, {
        cwd: "/",
        mcpServers: [
          {
            type: "http",
            name: "down",
            url: "http://127.0.0.1:1/mcp?key=mcp-query-secret-value",
            headers: [{ name: "Authorization", value: "Bearer mcp-header-secret-value" }],
          },
        ],
      })
      .catch((err: unknown) => err)) as acp.RequestError;
    connection.close();

    expect(failed).toBeInstanceOf(acp.RequestError);
    expect(failed.code).toBe(-32603);
    expect(failed.message).toMatch(/^Internal error: \S/);
    const wire = JSON.stringify(failed.toErrorResponse());
    expect(wire).not.toContain("mcp-query-secret-value");
    expect(wire).not.toContain("mcp-header-secret-value");
  });
});

describe("the contract", () => {
  test("is announced on initialize, with its version", async () => {
    const { model } = recording([{ text: "ok" }]);
    const s = await session(model);
    expect(s.init._meta?.[CONTRACT_META_KEY]).toBe(CONTRACT_VERSION);
    s.close();
  });

  test("holds what a turn reports: the stop reason and every call's usage and wall time", async () => {
    const { model } = recording([
      { toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"8812"}' }] },
      { text: "Order 8812 shipped." },
    ]);
    const s = await session(model);
    const response = await s.prompt("Where is order 8812?");
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    ajv.addSchema(contractDocument());
    const report = ajv.getSchema(`${contractDocument().$id}#/$defs/PromptResponseMeta`);
    expect(report?.(response._meta)).toBe(true);
    s.close();
  });

  test("refuses a session option that does not match it, naming where", async () => {
    const { model } = recording([{ text: "ok" }]);
    await expect(session(model, { [SESSION_META_KEY]: { maxIterations: 0 } })).rejects.toThrow(
      /session option \/maxIterations is invalid/,
    );
    await expect(
      session(model, { [SESSION_META_KEY]: { thinking: { mode: "deep" } } }),
    ).rejects.toThrow(/session option \/thinking is invalid/);
    await expect(session(model, { [SESSION_META_KEY]: "fast" })).rejects.toThrow(
      /session options are not an object/,
    );
  });

  test("ignores a session option it does not name, so a newer host can send one", async () => {
    const { model } = recording([{ text: "ok" }]);
    const s = await session(model, { [SESSION_META_KEY]: { someFutureOption: true } });
    const response = await s.prompt("hi");
    expect(response.stopReason).toBe("end_turn");
    s.close();
  });
});

describe("the session options ACP's own fields replaced", () => {
  test("are refused, naming the field to use", async () => {
    const { model } = recording([{ text: "ok" }]);
    const refused = async (options: Record<string, unknown>, use: RegExp) =>
      expect(session(model, { [SESSION_META_KEY]: options })).rejects.toThrow(use);
    await refused({ system: "x" }, /"system" is gone: use ACP's systemPrompt/);
    await refused({ modelCredential: "t" }, /"modelCredential" is gone: use ACP's providers\/set/);
    await refused({ modelEndpoint: "https://x.example/v1" }, /"modelEndpoint" is gone/);
    await refused({ modelEndpoints: {} }, /"modelEndpoints" is gone/);
  });
});

describe("the agent's provider routes", () => {
  test("reach the model resolver for every call of the session", async () => {
    const { model } = recording([{ text: "ok" }]);
    const accesses: (ModelAccess | undefined)[] = [];
    const route = {
      providerId: "anthropic",
      apiType: "anthropic",
      baseUrl: "https://gateway.example/anthropic/v1",
      headers: { Authorization: "Bearer turn-jwt" },
    };
    const s = await session(
      (_id, access) => {
        accesses.push(access);
        return model;
      },
      undefined,
      undefined,
      undefined,
      { routes: [route] },
    );
    await s.prompt("hi");
    expect(accesses.length).toBeGreaterThan(0);
    for (const access of accesses) {
      expect(access).toEqual({
        providers: { anthropic: { baseUrl: route.baseUrl, headers: route.headers } },
      });
    }
    s.close();
  });
});

describe("the agent's log lines", () => {
  test("name the session, its turn and its close, and never the credential", async () => {
    const info = spyOn(log, "info").mockImplementation(() => {});
    try {
      const { model } = recording([
        { toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"1"}' }] },
        { text: "done" },
      ]);
      const s = await session(model, undefined, undefined, undefined, {
        routes: [
          {
            providerId: "anthropic",
            apiType: "anthropic",
            baseUrl: "https://gateway.example/v1?k=v",
            headers: { Authorization: "Bearer turn-jwt-secret" },
          },
        ],
      });
      await s.prompt("hi");
      await s.agent.request(acp.methods.agent.session.close, { sessionId: s.sessionId });
      s.close();

      const lines = info.mock.calls.map(([message, fields]) => ({ message, fields }));
      const of = (message: string) => lines.filter((l) => l.message === message);
      expect(of("[acp] session opened")).toEqual([
        {
          message: "[acp] session opened",
          fields: {
            session_id: s.sessionId,
            model: DEFAULTS.model,
            mcp_servers: 1,
            history_messages: 0,
            model_endpoint_host: "gateway.example",
          },
        },
      ]);
      const [ended] = of("[acp] turn ended");
      expect(ended?.fields).toMatchObject({
        session_id: s.sessionId,
        stop_reason: "complete",
        model_calls: 2,
      });
      expect(typeof (ended?.fields as { duration_ms?: unknown } | undefined)?.duration_ms).toBe(
        "number",
      );
      expect(of("[acp] session closed")).toEqual([
        { message: "[acp] session closed", fields: { session_id: s.sessionId } },
      ]);
      expect(JSON.stringify(info.mock.calls)).not.toContain("turn-jwt-secret");
    } finally {
      info.mockRestore();
    }
  });

  test("count the host's history in messages", async () => {
    const info = spyOn(log, "info").mockImplementation(() => {});
    try {
      const { model } = recording([{ text: "ok" }]);
      const s = await session(model, {
        [SESSION_META_KEY]: {
          history: encodeMessages([
            { role: "user", content: [{ type: "text", text: "earlier question" }] },
            { role: "assistant", content: [{ type: "text", text: "earlier answer" }] },
          ]),
        },
      });
      s.close();
      const opened = info.mock.calls.find(([message]) => message === "[acp] session opened");
      expect(opened?.[1]).toMatchObject({ history_messages: 2 });
    } finally {
      info.mockRestore();
    }
  });

  test("give a turn's token totals", async () => {
    const info = spyOn(log, "info").mockImplementation(() => {});
    try {
      const { model } = recording(
        [{ text: "ok" }],
        [
          providerUsage({
            noCache: 200,
            cacheRead: 300,
            cacheWrite: 500,
            cacheWrite1h: 0,
            output: 50,
          }),
        ],
      );
      const s = await session(model);
      await s.prompt("hi");
      s.close();
      const ended = info.mock.calls.find(([message]) => message === "[acp] turn ended");
      expect(ended?.[1]).toMatchObject({ input_tokens: 1_000, output_tokens: 50 });
    } finally {
      info.mockRestore();
    }
  });

  test("end a cancelled turn as cancelled", async () => {
    const info = spyOn(log, "info").mockImplementation(() => {});
    try {
      mcp = startStubMcp(() => "late");
      const { model } = recording([
        { toolCalls: [{ toolCallId: "t1", toolName: "lookup_order", input: '{"orderId":"1"}' }] },
        { text: "never" },
      ]);
      let cancel: (() => void) | undefined;
      const s = await session(model, undefined, (u) => {
        if (u.sessionUpdate === "tool_call") cancel?.();
      });
      cancel = () =>
        void s.agent.notify(acp.methods.agent.session.cancel, { sessionId: s.sessionId });
      await s.prompt("go");
      s.close();
      const ended = info.mock.calls.find(([message]) => message === "[acp] turn ended");
      expect(ended?.[1]).toMatchObject({ session_id: s.sessionId, stop_reason: "cancelled" });
    } finally {
      info.mockRestore();
    }
  });

  test("log a failed turn's error class and status, never its message", async () => {
    const written: string[] = [];
    const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const format = process.env.NB_LOG_FORMAT;
    process.env.NB_LOG_FORMAT = "json";
    try {
      const echo = createEchoModel({ responses: [{ text: "never" }] });
      const rejected = () =>
        Object.assign(new Error("Rejected credential turn-jwt-secret"), {
          name: "AI_APICallError",
          statusCode: 401,
        });
      const model: LanguageModelV4 = {
        ...echo,
        doStream: () => Promise.reject(rejected()),
        doGenerate: () => Promise.reject(rejected()),
      };
      const s = await session(model, undefined, undefined, undefined, {
        routes: [
          {
            providerId: "anthropic",
            apiType: "anthropic",
            baseUrl: "https://gateway.example/v1",
            headers: { Authorization: "Bearer turn-jwt-secret" },
          },
        ],
      });
      await expect(s.prompt("hi")).rejects.toThrow();
      s.close();
      const failed = written
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => line.message === "[acp] turn failed");
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({
        session_id: s.sessionId,
        error: "AI_APICallError",
        status: 401,
      });
      expect(written.join("")).not.toContain("turn-jwt-secret");
    } finally {
      if (format === undefined) delete process.env.NB_LOG_FORMAT;
      else process.env.NB_LOG_FORMAT = format;
      stderr.mockRestore();
    }
  });

  test("name the sessions still open when the connection drops", async () => {
    const info = spyOn(log, "info").mockImplementation(() => {});
    try {
      const { model } = recording([{ text: "ok" }]);
      const s = await session(model);
      s.close();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const closed = info.mock.calls.find(([message]) => message === "[acp] connection closed");
      expect(closed?.[1]).toEqual({ open_sessions: [s.sessionId] });
    } finally {
      info.mockRestore();
    }
  });
});
