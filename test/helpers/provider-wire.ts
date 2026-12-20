import { afterAll, beforeAll } from "bun:test";
import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { createModelResolver } from "../../src/model/resolve.ts";

// What each provider's own adapter sends for a prompt. The adapters are pointed
// at a stand-in server that keeps each request body and refuses it, so a test
// can check the message order a provider's API receives.

export type WireItem = Record<string, unknown>;

/**
 * Start the stand-in server for the enclosing `describe`, and return the
 * function that sends a prompt through `provider`'s adapter and answers the
 * request body it sent.
 */
export function useProviderWire(): (
  provider: string,
  prompt: LanguageModelV4Prompt,
) => Promise<Record<string, unknown>> {
  let server: ReturnType<typeof Bun.serve>;
  let lastBody: Record<string, unknown> = {};
  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        lastBody = (await req.json()) as Record<string, unknown>;
        return Response.json({ error: { message: "kept" } }, { status: 400 });
      },
    });
  });
  afterAll(async () => {
    await server.stop(true);
  });

  return async (provider, prompt) => {
    lastBody = {};
    const route = { baseUrl: `http://127.0.0.1:${server.port}/v1`, headers: {} };
    const model = createModelResolver({})(`${provider}:m`, { providers: { [provider]: route } });
    try {
      const { stream } = await model.doStream({ prompt });
      for await (const _ of stream) {
        // drained
      }
    } catch {
      // The stand-in refuses every call; only the body it kept matters.
    }
    return lastBody;
  };
}

/** The provider's message list: `input` (Responses), `contents` (Gemini), else `messages`. */
export const itemsOf = (body: Record<string, unknown>): WireItem[] =>
  (body.input ?? body.contents ?? body.messages ?? []) as WireItem[];

/** Whether `item` is the provider's carrier of tool results, and nothing else. */
export function isToolResultCarrier(provider: string, item: WireItem | undefined): boolean {
  if (!item) return false;
  switch (provider) {
    case "anthropic":
      return (
        item.role === "user" &&
        (item.content as WireItem[]).every((part) => part.type === "tool_result")
      );
    case "openai":
      return item.type === "function_call_output";
    case "google":
      return (
        item.role === "user" &&
        (item.parts as WireItem[]).every((part) => "functionResponse" in part)
      );
    default:
      return item.role === "tool";
  }
}

/** The index of a user message directly after a tool message on a Chat Completions wire, or -1. */
export const wireUserAfterTool = (items: WireItem[]): number =>
  items.findIndex((m, i) => m.role === "user" && items[i - 1]?.role === "tool");
