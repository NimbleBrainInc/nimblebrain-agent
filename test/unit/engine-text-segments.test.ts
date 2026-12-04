import { describe, expect, it } from "bun:test";
import type { LanguageModelV4Message } from "@ai-sdk/provider";
import { StaticToolRouter } from "../../src/adapters/static-router.ts";
import { textContent } from "../../src/engine/content-helpers.ts";
import { AgentEngine } from "../../src/engine/engine.ts";
import type { EngineConfig, EngineEvent, ToolSchema } from "../../src/engine/types.ts";
import { createMockModel } from "../helpers/mock-model.ts";

const config: EngineConfig = {
  model: "test-model",
  maxIterations: 10,
  maxInputTokens: 500_000,
  maxOutputTokens: 16_384,
};
const USER: LanguageModelV4Message[] = [{ role: "user", content: [{ type: "text", text: "go" }] }];
const LOOKUP: ToolSchema = {
  name: "lookup",
  description: "lookup",
  inputSchema: { type: "object", properties: {} },
};

// Three model calls, each opening with text: the second and third segments
// follow earlier text that does not end in a newline.
function segmentedModel() {
  let call = 0;
  return createMockModel(async () => {
    call++;
    if (call < 3) {
      return {
        content: [
          { type: "text", text: `Step ${call}.` },
          { type: "tool-call", toolCallId: `t${call}`, toolName: "lookup", input: "{}" },
        ],
        finishReason: "tool-calls",
        inputTokens: 10,
        outputTokens: 5,
      };
    }
    return {
      content: [{ type: "text", text: "Done." }],
      finishReason: "stop",
      inputTokens: 10,
      outputTokens: 5,
    };
  });
}

describe("text segments across model calls", () => {
  it("streams each segment's text as the model wrote it, and joins segments only in the output", async () => {
    const deltas: string[] = [];
    const sink = {
      emit(event: EngineEvent) {
        if (event.type === "text.delta") deltas.push(event.data.text);
      },
    };
    const router = new StaticToolRouter([LOOKUP], () => ({
      content: textContent("ok"),
      isError: false,
    }));
    const engine = new AgentEngine(segmentedModel(), router, sink);
    const result = await engine.run(config, "system", USER, [LOOKUP]);

    // A host records the streamed text of a segment as the assistant message it
    // replays, so a separator in the stream would change that message's bytes.
    expect(deltas).toEqual(["Step 1.", "Step 2.", "Done."]);
    expect(result.output).toBe("Step 1.\n\nStep 2.\n\nDone.");
  });
});
