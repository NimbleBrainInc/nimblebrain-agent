import { describe, expect, it } from "bun:test";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { NoopEventSink } from "../../src/adapters/noop-events.ts";
import { StaticToolRouter } from "../../src/adapters/static-router.ts";
import { textContent } from "../../src/engine/content-helpers.ts";
import { AgentEngine } from "../../src/engine/engine.ts";
import type { EngineConfig, ResolvedThinking } from "../../src/engine/types.ts";
import { createEchoModel } from "../helpers/echo-model.ts";

/** The provider options the engine sends on its one model call for this model and thinking. */
async function sentProviderOptions(
  model: string,
  thinking: ResolvedThinking,
): Promise<LanguageModelV4CallOptions["providerOptions"]> {
  const calls: LanguageModelV4CallOptions[] = [];
  const echo = createEchoModel({ responses: [{ text: "ok", finishReason: "stop" }] });
  const orig = echo.doStream.bind(echo);
  echo.doStream = async (callOptions) => {
    calls.push(callOptions);
    return orig(callOptions);
  };
  const config: EngineConfig = {
    model,
    maxIterations: 1,
    maxInputTokens: 500_000,
    maxOutputTokens: 16_384,
    thinking,
  };
  await new AgentEngine(
    echo,
    new StaticToolRouter([], () => ({ content: textContent(""), isError: false })),
    new NoopEventSink(),
  ).run(config, "sys", [{ role: "user", content: [{ type: "text", text: "Hi." }] }], []);
  expect(calls).toHaveLength(1);
  return calls[0]?.providerOptions;
}

// Gemini 4 takes low/medium/high and rejects `minimal`, so `off` has nothing to send.
const GEMINI_4 = ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "gemini-4-argon"];

describe("AgentEngine — Gemini 4 thinking options", () => {
  for (const id of GEMINI_4) {
    for (const effort of ["low", "medium", "high"] as const) {
      it(`${id} sends thinkingLevel ${effort} when asked for it`, async () => {
        const options = await sentProviderOptions(`google:${id}`, {
          mode: "effort",
          effort,
          source: "operator",
        });
        expect(options?.google).toEqual({ thinkingConfig: { thinkingLevel: effort } });
      });
    }

    it(`${id} sends no thinking options for off, never minimal`, async () => {
      const options = await sentProviderOptions(`google:${id}`, { mode: "off" });
      expect(options?.google).toBeUndefined();
    });
  }
});
