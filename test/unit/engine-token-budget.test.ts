import { describe, expect, it } from "bun:test";
import { StaticToolRouter } from "../../src/adapters/static-router.ts";
import { summarizeMessages } from "../../src/conversation/compaction.ts";
import { textContent } from "../../src/engine/content-helpers.ts";
import { AgentEngine } from "../../src/engine/engine.ts";
import { tokenBudgetGate } from "../../src/engine/token-budget.ts";
import type {
  EngineConfig,
  EngineEvent,
  SpendGate,
  ToolResult,
  ToolSchema,
} from "../../src/engine/types.ts";
import { createMockModel } from "../helpers/mock-model.ts";

const baseConfig: EngineConfig = {
  model: "test-model",
  maxIterations: 25,
  maxInputTokens: 500_000,
  maxOutputTokens: 4_000,
};

const tools: ToolSchema[] = [
  { name: "test__score", description: "Score one item", inputSchema: {} },
];

/**
 * A long task under a token budget: call k reports k × 1,000 input tokens and
 * 100 output tokens, and asks for a tool on every call until the fifth, which
 * answers. Uncapped, the run spends 15,000 input and 500 output tokens.
 *
 * Per call it records whether the call carried the final-step reminder and
 * the output ceiling it was sent with. With `answerOnReminder` the model
 * answers on the first reminded call, as a model that heeds it does.
 */
function budgetedRun(budget: number | undefined, opts: { answerOnReminder?: boolean } = {}) {
  let calls = 0;
  const reminded: boolean[] = [];
  const maxOutput: (number | undefined)[] = [];
  const model = createMockModel((callOpts) => {
    calls++;
    const prompt = callOpts.prompt;
    const sawReminder = JSON.stringify(prompt[prompt.length - 1]).includes("final step");
    reminded.push(sawReminder);
    maxOutput.push(callOpts.maxOutputTokens);
    if (calls === 5 || (opts.answerOnReminder && sawReminder)) {
      return {
        content: [
          { type: "text", text: sawReminder ? "partial: some items scored" : "all scored" },
        ],
        inputTokens: calls * 1_000,
        outputTokens: 100,
      };
    }
    return {
      content: [
        { type: "tool-call", toolCallId: `call_${calls}`, toolName: "test__score", input: "{}" },
      ],
      inputTokens: calls * 1_000,
      outputTokens: 100,
    };
  });
  const events: EngineEvent[] = [];
  const engine = new AgentEngine(
    model,
    new StaticToolRouter(
      tools,
      (): ToolResult => ({ content: textContent("scored"), isError: false }),
    ),
    { emit: (e) => events.push(e) },
  );
  const config: EngineConfig = {
    ...baseConfig,
    ...(budget === undefined ? {} : { spend: tokenBudgetGate(budget) }),
  };
  return {
    run: () =>
      engine.run(
        config,
        "",
        [{ role: "user", content: [{ type: "text", text: "Score 12 items" }] }],
        tools,
      ),
    modelCalls: () => calls,
    reminded,
    maxOutput,
    events,
  };
}

const spent = (usage: { inputTokens: number; outputTokens: number }) =>
  usage.inputTokens + usage.outputTokens;

// With a 7,000-token budget: before call 2, 1,100 spent and 2 × (1,000 + 256)
// fits; before call 3, 3,200 spent leaves 3,800 and 2 × (2,000 + 256) does
// not, so call 3 carries the reminder, and is sent with the 1,800 output
// tokens the budget has left past its 2,000 input. Call 4 (6,300 spent, 700
// left, 3,000 projected) is refused.
describe("AgentEngine under a token budget", () => {
  it("reminds the model on the call before the budget would refuse one, and clamps that call's output", async () => {
    const r = budgetedRun(7_000);
    await r.run();

    expect(r.reminded).toEqual([false, false, true]);
    expect(r.maxOutput).toEqual([4_000, 4_000, 1_800]);
  });

  it("lets a model that heeds the reminder end the turn complete, with its answer, within the budget", async () => {
    const r = budgetedRun(7_000, { answerOnReminder: true });
    const result = await r.run();

    expect(result.stopReason).toBe("complete");
    expect(r.modelCalls()).toBe(3);
    expect(result.output).toContain("partial: some items scored");
    expect(spent(result.usage)).toBeLessThanOrEqual(7_000);
  });

  it("stops before a call that would pass the budget, as spend_limit naming no account", async () => {
    const r = budgetedRun(7_000);
    const result = await r.run();

    expect(result.stopReason).toBe("spend_limit");
    expect(result.spendAccountId).toBeUndefined();
    expect(r.modelCalls()).toBe(3);
    expect(result.iterations).toBe(3);
    expect(spent(result.usage)).toBe(6_300);
    const done = r.events.find((e) => e.type === "run.done");
    expect(done?.data.stopReason).toBe("spend_limit");
  });

  it("counts output against the budget, not only input", async () => {
    // Before call 3 a 5,300 budget has 2,300 left counting the first two calls'
    // input alone, enough for call 3's 2,000 input and the least output; with
    // their 200 output tokens it has 2,100 left, which is not.
    const r = budgetedRun(5_300);
    const result = await r.run();

    expect(result.stopReason).toBe("spend_limit");
    expect(r.modelCalls()).toBe(2);
    expect(spent(result.usage)).toBe(3_200);
  });

  it("runs to completion, unreminded and unclamped, when the budget is far above the run", async () => {
    const r = budgetedRun(1_000_000);
    const result = await r.run();

    expect(result.stopReason).toBe("complete");
    expect(r.reminded.every((x) => !x)).toBe(true);
    expect(r.maxOutput.every((m) => m === 4_000)).toBe(true);
  });
});

describe("tokenBudgetGate", () => {
  it("debits every call it is given, input and output, from one budget", () => {
    const gate = tokenBudgetGate(10_000);
    gate.debit({ inputTokens: 3_000, outputTokens: 200 });
    // A call the host makes outside the loop (a summary) is debited the same way.
    gate.debit({ inputTokens: 4_000, outputTokens: 300 });
    expect(gate.available?.()).toBe(2_500);
    expect(
      gate.check({ inputTokens: 2_000, maxOutputTokens: 4_000, minOutputTokens: 256 }),
    ).toEqual({ maxOutputTokens: 500 });
    expect(
      gate.check({ inputTokens: 2_300, maxOutputTokens: 4_000, minOutputTokens: 256 }),
    ).toEqual({ refused: true });
  });
});

describe("summarizeMessages under a spend gate", () => {
  it("sends the summary with the output ceiling the gate allows", async () => {
    const sent: (number | undefined)[] = [];
    const model = createMockModel((callOpts) => {
      sent.push(callOpts.maxOutputTokens);
      return { content: [{ type: "text", text: "summary" }], inputTokens: 100, outputTokens: 50 };
    });
    const spend: SpendGate = { check: () => ({ maxOutputTokens: 300 }), debit: () => {} };
    await summarizeMessages(model, [{ role: "user", content: "hello" }], { spend });
    expect(sent).toEqual([300]);
  });
});
