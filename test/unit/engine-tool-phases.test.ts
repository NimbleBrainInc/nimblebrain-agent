import { afterEach, describe, expect, it } from "bun:test";
import type { LanguageModelV4ToolCall } from "@ai-sdk/provider";
import { InMemoryTransport, Server } from "@modelcontextprotocol/server";
import { connectMcpToolRouter, type McpToolRouter } from "../../src/acp/mcp-tool-router.ts";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import { StaticToolRouter } from "../../src/adapters/static-router.ts";
import { textContent } from "../../src/engine/content-helpers.ts";
import {
  AgentEngine,
  orderPhases,
  resolveMaxParallelToolCallsPerSource,
} from "../../src/engine/engine.ts";
import type { EngineConfig, ToolCall, ToolResult, ToolSchema } from "../../src/engine/types.ts";
import { createMockModel } from "../helpers/mock-model.ts";

const config: EngineConfig = {
  model: "test-model",
  maxIterations: 5,
  maxInputTokens: 100_000,
  maxOutputTokens: 1_000,
};

const USER = [{ role: "user" as const, content: [{ type: "text" as const, text: "go" }] }];

function toolCall(
  id: string,
  toolName: string,
  input: Record<string, unknown> = {},
): LanguageModelV4ToolCall {
  return { type: "tool-call", toolCallId: id, toolName, input: JSON.stringify(input) };
}

/** One model message making `calls`, then a plain answer. */
function oneMessageModel(calls: LanguageModelV4ToolCall[]) {
  let turn = 0;
  return createMockModel(async () =>
    turn++ === 0 ? { content: calls } : { content: [{ type: "text" as const, text: "done" }] },
  );
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("orderPhases", () => {
  const reads = new Set(["r"]);
  const phasesOf = (names: string[]) =>
    orderPhases(
      names.map((n, i) => toolCall(`c${i}`, n)),
      (name) => reads.has(name),
    );

  it("runs a message of reads as one phase", () => {
    expect(phasesOf(["r", "r", "r"])).toEqual([[0, 1, 2]]);
  });

  it("gives every write a phase of its own, in model order", () => {
    expect(phasesOf(["w", "w"])).toEqual([[0], [1]]);
  });

  it("groups each maximal run of consecutive reads between writes", () => {
    expect(phasesOf(["r", "r", "w", "r", "w", "w", "r", "r"])).toEqual([
      [0, 1],
      [2],
      [3],
      [4],
      [5],
      [6, 7],
    ]);
  });

  it("has no phases for no calls", () => {
    expect(phasesOf([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Through an MCP server: the hint comes from its tools/list.
// ---------------------------------------------------------------------------

let router: McpToolRouter | undefined;
afterEach(async () => {
  await router?.close();
  router = undefined;
});

interface RecordServer {
  /** Calls in the order the server received them. */
  received: string[];
  /** Most calls the server held at once. */
  peak: () => number;
}

/**
 * An MCP server holding one record: `save_record` (unannotated, so a write)
 * sets it after a delay; `get_record` (read-only) answers it after a delay;
 * `nb__call_tool` (unannotated, as a host lists it) runs the tool it names.
 */
async function recordServer(opts: { writeMs?: number; readMs?: number } = {}) {
  let value = "old";
  let inFlight = 0;
  let peak = 0;
  const received: string[] = [];
  const run = async (name: string, args: Record<string, unknown>): Promise<string> => {
    if (name === "save_record") {
      await delay(opts.writeMs ?? 30);
      value = String(args.value);
      return "saved";
    }
    if (name === "get_record") {
      await delay(opts.readMs ?? 5);
      return value;
    }
    if (name === "nb__call_tool") {
      return run(String(args.tool), (args.arguments ?? {}) as Record<string, unknown>);
    }
    throw new Error(`unknown tool ${name}`);
  };

  const mcp = new Server({ name: "records", version: "1" }, { capabilities: { tools: {} } });
  mcp.setRequestHandler("tools/list", () => ({
    tools: [
      { name: "save_record", inputSchema: { type: "object" } },
      {
        name: "get_record",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true },
      },
      { name: "nb__call_tool", inputSchema: { type: "object" } },
    ],
  }));
  mcp.setRequestHandler("tools/call", async (request) => {
    const { name, arguments: args = {} } = request.params;
    received.push(name);
    inFlight++;
    peak = Math.max(peak, inFlight);
    try {
      const text = await run(name, args as Record<string, unknown>);
      return { content: [{ type: "text", text }], isError: false };
    } finally {
      inFlight--;
    }
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverSide);
  const server: RecordServer = { received, peak: () => peak };
  return { server, reachable: { name: "records", transport: () => clientSide } };
}

async function runOneMessage(calls: LanguageModelV4ToolCall[], signal?: AbortSignal) {
  if (!router) throw new Error("no router");
  const engine = new AgentEngine(oneMessageModel(calls), router, new NoopEventSink());
  return engine.run(
    { ...config, ...(signal ? { signal } : {}) },
    "system",
    USER,
    await router.availableTools(),
  );
}

function outputOf(result: Awaited<ReturnType<typeof runOneMessage>>, id: string): string {
  const call = result.toolCalls.find((c) => c.id === id);
  return JSON.stringify(call?.output);
}

describe("tool calls in one model message, through an MCP server", () => {
  it("runs a slow write before a read of the same record, so the read sees it", async () => {
    const { server, reachable } = await recordServer({ writeMs: 40, readMs: 1 });
    router = await connectMcpToolRouter([reachable]);

    const result = await runOneMessage([
      toolCall("w", "save_record", { value: "new" }),
      toolCall("r", "get_record"),
    ]);

    expect(server.received).toEqual(["save_record", "get_record"]);
    expect(outputOf(result, "r")).toContain("new");
    expect(outputOf(result, "r")).not.toContain("old");
    expect(server.peak()).toBe(1);
  });

  it("still runs a message of reads concurrently", async () => {
    const { server, reachable } = await recordServer({ readMs: 20 });
    router = await connectMcpToolRouter([reachable]);

    await runOneMessage([
      toolCall("r1", "get_record"),
      toolCall("r2", "get_record"),
      toolCall("r3", "get_record"),
    ]);

    expect(server.peak()).toBe(Math.min(resolveMaxParallelToolCallsPerSource(), 3));
  });

  it("treats an unannotated tool as a write", async () => {
    const { server, reachable } = await recordServer({ writeMs: 10 });
    router = await connectMcpToolRouter([reachable]);

    await runOneMessage([
      toolCall("w1", "save_record", { value: "a" }),
      toolCall("w2", "save_record", { value: "b" }),
      toolCall("w3", "save_record", { value: "c" }),
    ]);

    expect(server.received).toEqual(["save_record", "save_record", "save_record"]);
    expect(server.peak()).toBe(1);
  });

  it("treats nb__call_tool as a write whatever tool it names", async () => {
    // Classified by the name the model sent: the dispatcher lists no
    // annotations, so even a call through it to a read-only tool is a phase of
    // its own, and a read after it waits.
    const { server, reachable } = await recordServer({ writeMs: 40, readMs: 20 });
    router = await connectMcpToolRouter([reachable]);

    const result = await runOneMessage([
      toolCall("d1", "nb__call_tool", { tool: "save_record", arguments: { value: "new" } }),
      toolCall("d2", "nb__call_tool", { tool: "get_record" }),
      toolCall("r", "get_record"),
    ]);

    expect(server.peak()).toBe(1);
    expect(outputOf(result, "d2")).toContain("new");
    expect(outputOf(result, "r")).toContain("new");
  });

  it("starts no further phase once the run is cancelled", async () => {
    const { server, reachable } = await recordServer({ writeMs: 10 });
    router = await connectMcpToolRouter([reachable]);
    const controller = new AbortController();
    const inner = router;
    // Cancel as the first write finishes; the read after it must never start.
    const cancelling: McpToolRouter = {
      ...inner,
      availableTools: () => inner.availableTools(),
      close: () => inner.close(),
      execute: async (call, signal) => {
        const result = await inner.execute(call, signal);
        controller.abort();
        return result;
      },
    };
    const started: string[] = [];
    const engine = new AgentEngine(
      oneMessageModel([
        toolCall("w", "save_record", { value: "new" }),
        toolCall("r", "get_record"),
      ]),
      cancelling,
      {
        emit(event) {
          if (event.type === "tool.start") started.push((event.data as { id: string }).id);
        },
      },
    );

    await expect(
      engine.run(
        { ...config, signal: controller.signal },
        "system",
        USER,
        await inner.availableTools(),
      ),
    ).rejects.toThrow();
    // Never started, not started and refused: no tool.start for the read.
    expect(started).toEqual(["w"]);
    expect(server.received).toEqual(["save_record"]);
  });
});

// ---------------------------------------------------------------------------
// The per-source bound holds inside a read phase.
// ---------------------------------------------------------------------------

describe("the per-source cap within a read phase", () => {
  it("caps a long run of reads to one source, and the write after waits for all of them", async () => {
    const read: ToolSchema = {
      name: "people__get",
      description: "read",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
    };
    const write: ToolSchema = {
      name: "people__save",
      description: "write",
      inputSchema: { type: "object", properties: {} },
    };
    let inFlight = 0;
    let readPeak = 0;
    let readsDone = 0;
    let readsDoneAtWrite = -1;
    const execute = async (call: ToolCall): Promise<ToolResult> => {
      inFlight++;
      if (call.name === read.name) readPeak = Math.max(readPeak, inFlight);
      else readsDoneAtWrite = readsDone;
      await delay(5);
      inFlight--;
      if (call.name === read.name) readsDone++;
      // Distinct results, so the run supervisor's repeat guard never trips.
      return { content: textContent(`ok:${call.id}`), isError: false };
    };
    const tools = [read, write];
    const reads = Array.from({ length: 15 }, (_, i) => toolCall(`r${i}`, read.name));
    const engine = new AgentEngine(
      oneMessageModel([...reads, toolCall("w", write.name)]),
      new StaticToolRouter(tools, execute),
      new NoopEventSink(),
    );
    await engine.run(config, "system", USER, tools);

    expect(readPeak).toBe(Math.min(resolveMaxParallelToolCallsPerSource(), 15));
    expect(readsDoneAtWrite).toBe(15);
  });
});
