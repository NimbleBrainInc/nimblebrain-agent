import { describe, expect, it } from "bun:test";
import type { LanguageModelV4Message } from "@ai-sdk/provider";
import { StaticToolRouter } from "../../src/adapters/static-router.ts";
import { textContent } from "../../src/engine/content-helpers.ts";
import { AgentEngine } from "../../src/engine/engine.ts";
import type {
  EngineConfig,
  EngineEvent,
  EventSink,
  ToolCall,
  ToolResult,
  ToolSchema,
} from "../../src/engine/types.ts";
import { createMockModel } from "../helpers/mock-model.ts";

const config: EngineConfig = {
  model: "test-model",
  maxIterations: 10,
  maxInputTokens: 500_000,
  maxOutputTokens: 16_384,
};

const stuckToolSchema: ToolSchema = {
  name: "stuck",
  description: "Always returns the same error.",
  inputSchema: { type: "object", properties: {} },
};

function collect(events: EngineEvent[]): EventSink {
  return { emit: (e) => events.push(e) };
}

describe("engine ↔ supervisor wiring", () => {
  it("keeps a tripped tool listed and refuses its repeats, so the prompt's front is unchanged", async () => {
    // A doomed loop: the same call on every turn, to the iteration limit.
    const offered: string[] = [];
    const model = createMockModel((opts) => {
      offered.push(JSON.stringify(opts.tools));
      return {
        content: [
          {
            type: "tool-call",
            toolCallId: `call-${offered.length}`,
            toolName: "stuck",
            input: JSON.stringify({}),
          },
        ],
        inputTokens: 1,
        outputTokens: 1,
      };
    });

    let toolCallCount = 0;
    const handler = (): ToolResult => {
      toolCallCount += 1;
      return { content: textContent("Request failed with status code 400"), isError: true };
    };

    const events: EngineEvent[] = [];
    const engine = new AgentEngine(
      model,
      new StaticToolRouter([stuckToolSchema], handler),
      collect(events),
    );
    const messages: LanguageModelV4Message[] = [
      { role: "user", content: [{ type: "text", text: "do the thing" }] },
    ];
    const result = await engine.run(config, "system base", messages, [stuckToolSchema]);

    expect(toolCallCount).toBe(3);
    expect(offered).toHaveLength(config.maxIterations);
    expect(new Set(offered).size).toBe(1);
    expect(result.stopReason).toBe("max_iterations");

    // Every call the model made has its tool.start and tool.done, refused ones
    // included, so a client's history has no tool call without a result.
    const starts = events.filter((e) => e.type === "tool.start");
    const done = events
      .filter((e) => e.type === "tool.done")
      .map((e) => e.data as Record<string, unknown>);
    expect(starts).toHaveLength(config.maxIterations);
    expect(done).toHaveLength(config.maxIterations);
    expect(done.filter((d) => d.supervisorTripped === true)).toEqual([done[2]!]);
    expect(done[2]).toMatchObject({ trippedTool: "stuck", consecutiveRepeats: 3, ok: false });
    for (const refused of done.slice(3)) {
      expect(refused.ok).toBe(false);
      expect(refused.held).toBeUndefined();
      expect(String(refused.output)).toContain("was not run");
    }
  });

  it("does not trip when tool results vary across calls", async () => {
    let callIdx = 0;
    const model = createMockModel(() => {
      callIdx += 1;
      if (callIdx > 4) {
        return {
          content: [{ type: "text", text: "Done after exploration." }],
          inputTokens: 1,
          outputTokens: 1,
        };
      }
      return {
        content: [
          {
            type: "tool-call",
            toolCallId: `call-${callIdx}`,
            toolName: "stuck",
            input: JSON.stringify({}),
          },
        ],
        inputTokens: 1,
        outputTokens: 1,
      };
    });

    let toolIdx = 0;
    const handler = (_call: ToolCall): ToolResult => {
      toolIdx += 1;
      // Different error each time — supervisor should never trip.
      return {
        content: textContent(`Request failed with status code ${400 + toolIdx}`),
        isError: true,
      };
    };

    const events: EngineEvent[] = [];
    const engine = new AgentEngine(
      model,
      new StaticToolRouter([stuckToolSchema], handler),
      collect(events),
    );

    const result = await engine.run(
      config,
      "system",
      [{ role: "user", content: [{ type: "text", text: "go" }] }],
      [stuckToolSchema],
    );

    expect(result.stopReason).toBe("complete");
    expect(toolIdx).toBe(4);
    const tripped = events.filter(
      (e) =>
        e.type === "tool.done" && (e.data as Record<string, unknown>).supervisorTripped === true,
    );
    expect(tripped.length).toBe(0);
  });

  it("one inner tool trips a tool that calls others by name, and another inner tool still runs", async () => {
    const callTool: ToolSchema = {
      name: "call_tool",
      description: "Calls a tool by name.",
      inputSchema: { type: "object", properties: { name: { type: "string" } } },
    };
    const other: ToolSchema = { ...stuckToolSchema, name: "other" };
    // Inner "a" four times, then inner "b", then a different tool.
    const turns = [
      ...["a", "a", "a", "a", "b"].map((name) => ({ toolName: "call_tool", input: { name } })),
      { toolName: "other", input: {} },
    ];
    let turn = 0;
    const model = createMockModel(() => {
      const next = turns[turn++];
      return {
        content: next
          ? [
              {
                type: "tool-call",
                toolCallId: `call-${turn}`,
                toolName: next.toolName,
                input: JSON.stringify(next.input),
              },
            ]
          : [{ type: "text", text: "done" }],
      };
    });

    const executed: string[] = [];
    const handler = (call: ToolCall): ToolResult => {
      const inner = String(call.input.name ?? call.name);
      executed.push(inner);
      return inner === "a"
        ? { content: textContent("a: bad request"), isError: true }
        : { content: textContent(`${inner}: ok`), isError: false };
    };
    const events: EngineEvent[] = [];
    const engine = new AgentEngine(
      model,
      new StaticToolRouter([callTool, other], handler),
      collect(events),
    );
    await engine.run(
      config,
      "system",
      [{ role: "user", content: [{ type: "text", text: "go" }] }],
      [callTool, other],
    );

    expect(executed).toEqual(["a", "a", "a", "b", "other"]);
    const outputs = events
      .filter((e) => e.type === "tool.done")
      .map((e) => String((e.data as Record<string, unknown>).output));
    expect(outputs[3]).toContain("was not run");
    expect(outputs.slice(4)).toEqual(["b: ok", "other: ok"]);
  });

  it("a tripped tool is still checked and run, and that call is how it recovers", async () => {
    // Three identical invalid calls trip `log`. The model then calls it again,
    // first with the same invalid input, which input validation rejects without
    // reaching the tool, then with valid input, which runs and clears the trip.
    const logSchema: ToolSchema = {
      name: "log",
      description: "Records an interaction.",
      inputSchema: {
        type: "object",
        properties: { kind: { type: "string" } },
        required: ["kind"],
        additionalProperties: false,
      },
    };

    const offered: string[][] = [];
    const model = createMockModel((opts) => {
      const names = (opts.tools ?? []).map((t) => (t as { name?: string }).name ?? "");
      offered.push(names);
      const turn = offered.length;
      const callLog = (input: Record<string, unknown>) => ({
        content: [
          {
            type: "tool-call" as const,
            toolCallId: `call-${turn}`,
            toolName: "log",
            input: JSON.stringify(input),
          },
        ],
        inputTokens: 1,
        outputTokens: 1,
      });
      // Turns 1-4 send the wrong shape (turn 4 after the trip);
      // turn 5 sends the corrected shape; turn 6 finishes.
      if (turn <= 4) return callLog({ type: "meeting" });
      if (turn === 5) return callLog({ kind: "meeting" });
      return { content: [{ type: "text", text: "done" }], inputTokens: 1, outputTokens: 1 };
    });

    const executed: ToolCall[] = [];
    const handler = (call: ToolCall): ToolResult => {
      executed.push(call);
      return { content: textContent('{"interaction":{"id":"ix_1"}}'), isError: false };
    };

    const events: EngineEvent[] = [];
    const engine = new AgentEngine(
      model,
      new StaticToolRouter([logSchema], handler),
      collect(events),
    );
    const result = await engine.run(
      config,
      "system",
      [{ role: "user", content: [{ type: "text", text: "go" }] }],
      [logSchema],
    );
    expect(result.stopReason).toBe("complete");

    // Listed on every turn, tripped or not.
    expect(offered.map((names) => names.includes("log"))).toEqual(Array(6).fill(true));

    // Only the valid call reached the tool: the invalid call on turn 4 was
    // rejected by validation.
    expect(executed.map((c) => c.input)).toEqual([{ kind: "meeting" }]);

    const done = events
      .filter((e) => e.type === "tool.done")
      .map((e) => e.data as Record<string, unknown>);
    expect(done).toHaveLength(5);
    // Turn 4: the probation directive, which does not call the tool disabled.
    expect(done[3]!.supervisorTripped).toBe(true);
    expect(String(done[3]!.output)).toContain("This call to `log` made no progress.");
    expect(String(done[3]!.output)).not.toContain(" ran");
    expect(String(done[3]!.output)).not.toContain("disabled");
    // Turn 5: the real result, untouched.
    expect(done[4]!.supervisorTripped).toBeUndefined();
    expect(done[4]!.ok).toBe(true);
    expect(done[4]!.output).toBe('{"interaction":{"id":"ix_1"}}');
  });

  it("refuses an identical repeat of a success-tripped call without running it", async () => {
    // Three identical writes return the same "ok" and trip `save`. Calling it
    // again with that same input must not write a fourth time; calling
    // it with a different input runs, and that call recovers the tool.
    const saveSchema: ToolSchema = {
      name: "save",
      description: "Saves a record.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    };

    const offered: string[][] = [];
    let promptAfterRefusal = "";
    const model = createMockModel((opts) => {
      const names = (opts.tools ?? []).map((t) => (t as { name?: string }).name ?? "");
      offered.push(names);
      const turn = offered.length;
      if (turn === 5) promptAfterRefusal = JSON.stringify(opts.prompt[opts.prompt.length - 1]);
      const callSave = (id: string) => ({
        content: [
          {
            type: "tool-call" as const,
            toolCallId: `call-${turn}`,
            toolName: "save",
            input: JSON.stringify({ id }),
          },
        ],
        inputTokens: 1,
        outputTokens: 1,
      });
      // Turns 1-4 save "a" (turn 4 after the trip); turn 5 saves
      // "b"; turn 6 finishes.
      if (turn <= 4) return callSave("a");
      if (turn === 5) return callSave("b");
      return { content: [{ type: "text", text: "done" }], inputTokens: 1, outputTokens: 1 };
    });

    const executed: ToolCall[] = [];
    const handler = (call: ToolCall): ToolResult => {
      executed.push(call);
      const id = (call.input as { id: string }).id;
      return { content: textContent(id === "a" ? "ok" : `saved ${id}`), isError: false };
    };

    const events: EngineEvent[] = [];
    const engine = new AgentEngine(
      model,
      new StaticToolRouter([saveSchema], handler),
      collect(events),
    );
    const result = await engine.run(
      config,
      "system",
      [{ role: "user", content: [{ type: "text", text: "go" }] }],
      [saveSchema],
    );
    expect(result.stopReason).toBe("complete");

    // The repeat on turn 4 never reached the tool; the different input did.
    expect(executed.map((c) => c.input)).toEqual([
      { id: "a" },
      { id: "a" },
      { id: "a" },
      { id: "b" },
    ]);

    // Listed on every turn, tripped or not.
    expect(offered.map((names) => names.includes("save"))).toEqual(Array(6).fill(true));

    // The refused call reaches the model as an error result naming the repeat.
    expect(promptAfterRefusal).toContain("was not run");

    // The different input's real result went through untouched.
    const done = events
      .filter((e) => e.type === "tool.done")
      .map((e) => e.data as Record<string, unknown>);
    const last = done[done.length - 1]!;
    expect(last.ok).toBe(true);
    expect(last.output).toBe("saved b");
    expect(last.supervisorTripped).toBeUndefined();
  });

  // The trade the refusal takes: a tool whose answer for one input changes
  // over time cannot recover through that input once it has tripped on it.
  it("refuses the identical repeat even when the tool's answer would now differ", async () => {
    const statusSchema: ToolSchema = {
      name: "job_status",
      description: "Reads a job's status.",
      inputSchema: {
        type: "object",
        properties: { job: { type: "string" } },
        required: ["job"],
      },
    };

    let turn = 0;
    let promptAfterRefusal = "";
    const model = createMockModel((opts) => {
      turn++;
      if (turn === 5) promptAfterRefusal = JSON.stringify(opts.prompt[opts.prompt.length - 1]);
      if (turn <= 4) {
        return {
          content: [
            {
              type: "tool-call" as const,
              toolCallId: `call-${turn}`,
              toolName: "job_status",
              input: JSON.stringify({ job: "j1" }),
            },
          ],
          inputTokens: 1,
          outputTokens: 1,
        };
      }
      return { content: [{ type: "text", text: "done" }], inputTokens: 1, outputTokens: 1 };
    });

    // "running" three times trips the tool; the fourth read would say "done".
    let reads = 0;
    const handler = (): ToolResult => {
      reads++;
      return { content: textContent(reads <= 3 ? "running" : "done"), isError: false };
    };

    const engine = new AgentEngine(
      model,
      new StaticToolRouter([statusSchema], handler),
      collect([]),
    );
    await engine.run(
      config,
      "system",
      [{ role: "user", content: [{ type: "text", text: "go" }] }],
      [statusSchema],
    );

    // The fourth read never ran, so the "done" it would have returned is unseen.
    expect(reads).toBe(3);
    expect(promptAfterRefusal).toContain("was not run");
    expect(promptAfterRefusal).not.toContain('"done"');
  });

  it("refuses a call a beforeToolCall hook rewrites into the tripped input", async () => {
    const saveSchema: ToolSchema = {
      name: "save",
      description: "Saves a record.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    };

    let turn = 0;
    const model = createMockModel(() => {
      turn++;
      // Turns 1-3 save "a" and trip the tool; turn 4 sends "z",
      // which the hook rewrites back to "a".
      if (turn <= 4) {
        return {
          content: [
            {
              type: "tool-call" as const,
              toolCallId: `call-${turn}`,
              toolName: "save",
              input: JSON.stringify({ id: turn <= 3 ? "a" : "z" }),
            },
          ],
          inputTokens: 1,
          outputTokens: 1,
        };
      }
      return { content: [{ type: "text", text: "done" }], inputTokens: 1, outputTokens: 1 };
    });

    const executed: ToolCall[] = [];
    const handler = (call: ToolCall): ToolResult => {
      executed.push(call);
      return { content: textContent("ok"), isError: false };
    };

    const engine = new AgentEngine(model, new StaticToolRouter([saveSchema], handler), collect([]));
    await engine.run(
      {
        ...config,
        hooks: {
          beforeToolCall: (call) =>
            (call.input as { id?: string }).id === "z" ? { ...call, input: { id: "a" } } : call,
        },
      },
      "system",
      [{ role: "user", content: [{ type: "text", text: "go" }] }],
      [saveSchema],
    );

    expect(executed.map((c) => c.input)).toEqual([{ id: "a" }, { id: "a" }, { id: "a" }]);
  });
});
