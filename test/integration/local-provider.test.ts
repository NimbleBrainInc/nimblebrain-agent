import { afterEach, expect, test } from "bun:test";
import { createModelResolver, type ProviderRoute } from "../../src/model/resolve.ts";
import { resolveMaxOutputTokens } from "../../src/runtime/resolve-max-output-tokens.ts";
import { resolveMessageBudget } from "../../src/runtime/resolve-message-budget.ts";

// `local` is any OpenAI-compatible server (Ollama, LM Studio, vLLM), reached
// only on the route a client sets with ACP's `providers/set`: its base URL, and
// headers only when the route carries a credential. Its model ids are whatever
// the server serves.

const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }];

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(async () => {
  await server?.stop(true);
  server = undefined;
});

interface Seen {
  path: string;
  headers: Headers;
  body: Record<string, unknown>;
}

/** A stand-in OpenAI-compatible server that streams one reply and reports its usage. */
function startServer(seen: Seen[]): string {
  const chunk = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
  const base = { id: "c1", object: "chat.completion.chunk", created: 0, model: "m" };
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      seen.push({
        path: new URL(req.url).pathname,
        headers: req.headers,
        body: (await req.json()) as Record<string, unknown>,
      });
      const sse =
        chunk({
          ...base,
          choices: [{ index: 0, delta: { role: "assistant", content: "hello" } }],
        }) +
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        chunk({ ...base, choices: [], usage: { prompt_tokens: 13, completion_tokens: 5 } }) +
        "data: [DONE]\n\n";
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return `http://127.0.0.1:${server.port}/v1`;
}

async function stream(
  resolve: ReturnType<typeof createModelResolver>,
  model: string,
  route: ProviderRoute,
) {
  const { stream } = await resolve(model, { providers: { local: route } }).doStream({ prompt });
  const parts: { type: string; delta?: string; usage?: unknown }[] = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

// The process's own OpenAI key is set, to show it never follows a local route.
const resolverWithWorkerKeys = () =>
  createModelResolver({ OPENAI_API_KEY: "worker-key", OPENAI_BASE_URL: "http://127.0.0.1:1/v1" });

test("a route with no headers sends no Authorization, and the call streams with its usage", async () => {
  const seen: Seen[] = [];
  const baseUrl = startServer(seen);
  const parts = await stream(resolverWithWorkerKeys(), "local:llama3.2:3b", {
    baseUrl,
    headers: {},
  });

  expect(seen).toHaveLength(1);
  expect(seen[0]?.path).toBe("/v1/chat/completions");
  expect(seen[0]?.headers.get("authorization")).toBeNull();
  // A model id is everything after the provider, colons and all (Ollama's tags).
  expect(seen[0]?.body.model).toBe("llama3.2:3b");
  expect(seen[0]?.body.stream_options).toEqual({ include_usage: true });
  expect(
    parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join(""),
  ).toBe("hello");
  expect(parts.find((p) => p.type === "finish")?.usage).toMatchObject({
    inputTokens: { total: 13 },
    outputTokens: { total: 5 },
  });
});

test("a route with a credential sends exactly its headers", async () => {
  const seen: Seen[] = [];
  const baseUrl = startServer(seen);
  await stream(resolverWithWorkerKeys(), "local:Qwen/Qwen3-8B", {
    baseUrl,
    headers: { Authorization: "Bearer run-credential" },
  });
  expect(seen[0]?.headers.get("authorization")).toBe("Bearer run-credential");
  expect(seen[0]?.body.model).toBe("Qwen/Qwen3-8B");
});

test("without a route, local refuses naming providers/set; disabled, it refuses as disabled", () => {
  // No environment variable routes it: only a client's providers/set does.
  const resolve = createModelResolver({ LOCAL_BASE_URL: "http://127.0.0.1:11434/v1" });
  expect(() => resolve("local:llama3.2")).toThrow(
    /Provider "local" has no route: the client must set its base URL with ACP's providers\/set/,
  );
  expect(() => resolve("local:llama3.2", { providers: {} })).toThrow(/providers\/set/);
  expect(() => resolve("local:llama3.2", { providers: { local: null } })).toThrow(
    /"local" is disabled/,
  );
});

test("a local model outside the catalog runs on the session's own limits", () => {
  const model = "local:my-finetune-q4";
  // The output ceiling is the session's value; with none, the agent's default.
  expect(resolveMaxOutputTokens({ configValue: 2_048, model })).toBe(2_048);
  // The message budget is the session's input cap, with no window to subtract from.
  const { budget, breakdown } = resolveMessageBudget({
    model,
    configMaxInputTokens: 24_000,
    systemPrompt: "",
    tools: [],
    maxOutputTokens: 2_048,
  });
  expect(budget).toBe(24_000);
  expect(breakdown.modelContextWindow).toBeNull();
});
