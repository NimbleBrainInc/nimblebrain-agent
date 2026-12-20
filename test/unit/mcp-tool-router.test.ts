import { afterEach, describe, expect, jest, test } from "bun:test";
import { InMemoryTransport, Server } from "@modelcontextprotocol/server";
import {
  connectMcpToolRouter,
  type McpToolRouter,
  TOOL_CALL_TIMEOUT_MS,
} from "../../src/acp/mcp-tool-router.ts";
import { AgentEngine } from "../../src/engine/engine.ts";
import { MODEL_MESSAGE_ID_META_KEY, TOOL_CALL_ID_META_KEY } from "../../src/engine/types.ts";
import { createMockModel } from "../helpers/mock-model.ts";

interface Received {
  name: string;
  meta: Record<string, unknown> | undefined;
}

let router: McpToolRouter | undefined;
afterEach(async () => {
  jest.useRealTimers();
  await router?.close();
  router = undefined;
});

/** An MCP server that lists one tool and answers a call to any name, keeping each request. */
async function server(listed: string) {
  const received: Received[] = [];
  const mcp = new Server({ name: listed, version: "1" }, { capabilities: { tools: {} } });
  mcp.setRequestHandler("tools/list", () => ({
    tools: [{ name: listed, inputSchema: { type: "object" } }],
  }));
  mcp.setRequestHandler("tools/call", (request) => {
    const { name, _meta } = request.params;
    received.push({ name, meta: _meta });
    const known = name === listed;
    return { content: [{ type: "text", text: `${name}: answered` }], isError: !known };
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverSide);
  return { received, reachable: { name: listed, transport: () => clientSide } };
}

const call = (name: string) => ({ id: "c1", name, input: {} });

describe("a call to a tool name no server listed", () => {
  test("goes to the one connected server", async () => {
    const one = await server("listed");
    router = await connectMcpToolRouter([one.reachable]);
    const result = await router.execute(call("unlisted"));
    expect(one.received.map((r) => r.name)).toEqual(["unlisted"]);
    expect(result.content).toEqual([{ type: "text", text: "unlisted: answered" }]);
    expect(result.isError).toBe(true);
  });

  test("is unknown when more than one server is connected", async () => {
    const one = await server("first");
    const two = await server("second");
    router = await connectMcpToolRouter([one.reachable, two.reachable]);
    const result = await router.execute(call("unlisted"));
    expect(result).toEqual({
      content: [{ type: "text", text: "Unknown tool: unlisted" }],
      isError: true,
    });
    expect([...one.received, ...two.received]).toEqual([]);
  });

  test("reaches that server from the engine's loop", async () => {
    const one = await server("listed");
    router = await connectMcpToolRouter([one.reachable]);
    await run(router, [["unlisted"]]);
    expect(one.received.map((r) => r.name)).toEqual(["unlisted"]);
  });
});

/** Run a model that makes `messages` in turn, each naming the tools it calls, then stops. */
async function run(tools: McpToolRouter, messages: string[][]) {
  let turn = 0;
  const model = createMockModel(() => {
    const names = messages[turn++];
    return {
      content: names
        ? names.map((toolName, i) => ({
            type: "tool-call" as const,
            toolCallId: `c${turn}-${i}`,
            toolName,
            // Distinct, so the repeat guard sees no repeats.
            input: JSON.stringify({ n: turn * 10 + i }),
          }))
        : [{ type: "text" as const, text: "done" }],
    };
  });
  await new AgentEngine(model, tools, { emit() {} }).run(
    { model: "test-model", maxIterations: 5, maxInputTokens: 100_000, maxOutputTokens: 1_000 },
    "system",
    [{ role: "user", content: [{ type: "text", text: "go" }] }],
    await tools.availableTools(),
  );
}

describe("the model message id on tools/call", () => {
  test("is one per model message, shared by its calls past the parallel limit", async () => {
    const one = await server("listed");
    router = await connectMcpToolRouter([one.reachable]);
    // Seven calls: one more than run at once against one source.
    await run(router, [Array(7).fill("listed"), ["listed", "unlisted"]]);

    const ids = one.received.map((r) => r.meta?.[MODEL_MESSAGE_ID_META_KEY]);
    expect(ids).toHaveLength(9);
    expect(typeof ids[0]).toBe("string");
    expect(new Set(ids.slice(0, 7)).size).toBe(1);
    expect(new Set(ids.slice(7)).size).toBe(1);
    expect(ids[7]).not.toBe(ids[0]);
  });

  test("is the documented key", () => {
    expect(MODEL_MESSAGE_ID_META_KEY).toBe("ai.nimblebrain/model-message-id");
  });
});

describe("the tool-call id on tools/call", () => {
  test("is the tool-use id the model gave each call", async () => {
    const one = await server("listed");
    router = await connectMcpToolRouter([one.reachable]);
    await run(router, [["listed", "listed"], ["unlisted"]]);

    expect(one.received.map((r) => r.meta?.[TOOL_CALL_ID_META_KEY])).toEqual([
      "c1-0",
      "c1-1",
      "c2-0",
    ]);
  });

  test("rides beside the model message id on the same request", async () => {
    const one = await server("listed");
    router = await connectMcpToolRouter([one.reachable]);
    await run(router, [["listed"]]);

    const [meta] = one.received.map((r) => r.meta);
    expect(meta?.[TOOL_CALL_ID_META_KEY]).toBe("c1-0");
    expect(typeof meta?.[MODEL_MESSAGE_ID_META_KEY]).toBe("string");
  });

  test("is the documented key", () => {
    expect(TOOL_CALL_ID_META_KEY).toBe("ai.nimblebrain/tool-call-id");
  });
});

/**
 * An MCP server whose one tool answers after `runsMs`, sending a progress
 * notification every `progressEveryMs` when the call asked for progress.
 */
async function slowServer(runsMs: number, progressEveryMs?: number) {
  const progressTokens: unknown[] = [];
  const mcp = new Server({ name: "slow", version: "1" }, { capabilities: { tools: {} } });
  mcp.setRequestHandler("tools/list", () => ({
    tools: [{ name: "slow", inputSchema: { type: "object" } }],
  }));
  mcp.setRequestHandler("tools/call", async (_request, ctx) => {
    const progressToken = ctx.mcpReq._meta?.progressToken;
    progressTokens.push(progressToken);
    let elapsed = 0;
    const step = progressEveryMs ?? runsMs;
    while (elapsed < runsMs) {
      await new Promise((resolve) => setTimeout(resolve, step));
      elapsed += step;
      if (progressEveryMs !== undefined && progressToken !== undefined && elapsed < runsMs) {
        await ctx.mcpReq.notify({
          method: "notifications/progress",
          params: { progressToken, progress: elapsed, total: runsMs },
        });
      }
    }
    return { content: [{ type: "text", text: "slow: answered" }] };
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverSide);
  return { progressTokens, reachable: { name: "slow", transport: () => clientSide } };
}

/** Let the in-memory transport's message hops run between timer advances. */
async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** Advance fake time by `ms` in one-minute steps, settling after each, until `done`. */
async function advance(ms: number, done: () => boolean) {
  const step = 60_000;
  for (let t = 0; t < ms && !done(); t += step) {
    jest.advanceTimersByTime(Math.min(step, ms - t));
    await settle();
  }
}

/** Start a call under fake timers; `outcome()` is its result or error once it settles. */
async function startSlowCall(r: McpToolRouter) {
  jest.useFakeTimers();
  let outcome: { ok: true; text: string } | { ok: false; error: string } | undefined;
  r.execute(call("slow")).then(
    (result) => {
      const [first] = result.content;
      outcome = { ok: true, text: first?.type === "text" ? first.text : "" };
    },
    (err: unknown) => {
      outcome = { ok: false, error: String(err) };
    },
  );
  await settle();
  return () => outcome;
}

describe("a tool call's timeout", () => {
  test("outlasts the MCP SDK's 60-second request default", async () => {
    const slow = await slowServer(5 * 60_000);
    router = await connectMcpToolRouter([slow.reachable]);
    const outcome = await startSlowCall(router);

    await advance(61_000, () => outcome() !== undefined);
    expect(outcome()).toBeUndefined();

    await advance(5 * 60_000, () => outcome() !== undefined);
    expect(outcome()).toEqual({ ok: true, text: "slow: answered" });
  });

  test("ends a call that goes silent for the whole timeout", async () => {
    const slow = await slowServer(TOOL_CALL_TIMEOUT_MS + 10 * 60_000);
    router = await connectMcpToolRouter([slow.reachable]);
    const outcome = await startSlowCall(router);

    await advance(TOOL_CALL_TIMEOUT_MS - 60_000, () => outcome() !== undefined);
    expect(outcome()).toBeUndefined();

    await advance(2 * 60_000, () => outcome() !== undefined);
    expect(outcome()?.ok).toBe(false);
  });

  test("restarts on each progress notification, so a call reporting progress runs past it", async () => {
    // Progress every 10 minutes, for twice the timeout: no gap reaches it.
    const slow = await slowServer(2 * TOOL_CALL_TIMEOUT_MS, 10 * 60_000);
    router = await connectMcpToolRouter([slow.reachable]);
    const outcome = await startSlowCall(router);

    await advance(2 * TOOL_CALL_TIMEOUT_MS + 60_000, () => outcome() !== undefined);
    expect(slow.progressTokens).toHaveLength(1);
    expect(slow.progressTokens[0]).toBeDefined();
    expect(outcome()).toEqual({ ok: true, text: "slow: answered" });
  });
});
