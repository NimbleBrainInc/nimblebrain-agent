import { describe, expect, it } from "bun:test";
import { afterUpdates } from "../../src/acp/agent.ts";
import type { ToolCall, ToolResult, ToolRouter } from "../../src/engine/types.ts";

describe("afterUpdates", () => {
  it("starts a tool call only after the updates streamed before it are written", async () => {
    const order: string[] = [];
    const inner: ToolRouter = {
      availableTools: async () => [],
      async execute(call: ToolCall): Promise<ToolResult> {
        order.push(`call ${call.name}`);
        return { content: [{ type: "text", text: "ok" }], isError: false };
      },
    };
    let written!: () => void;
    const pending = new Promise<void>((resolve) => {
      written = resolve;
    });
    const router = afterUpdates(inner, () =>
      pending.then(() => void order.push("updates written")),
    );

    const result = router.execute({ id: "t1", name: "lookup", input: {} });
    await Promise.resolve();
    expect(order).toEqual([]);
    written();
    await result;

    expect(order).toEqual(["updates written", "call lookup"]);
  });
});
