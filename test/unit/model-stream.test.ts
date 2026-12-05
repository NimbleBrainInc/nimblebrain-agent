import { describe, expect, it } from "bun:test";
import { createAnthropic } from "@ai-sdk/anthropic";
import {
  APICallError,
  type LanguageModelV4,
  type LanguageModelV4CallOptions,
  type LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { createProviderStreamError } from "@ai-sdk/provider-utils";
import { modelCallError } from "../../src/acp/model-error.ts";
import { withRetry } from "../../src/engine/retry.ts";
import {
  callModel,
  ModelStreamError,
  ModelStreamStallError,
  NO_FINISH_PART_RAW,
} from "../../src/model/stream.ts";
import { createEchoModel } from "../helpers/echo-model.ts";

function userPrompt(text: string): LanguageModelV4CallOptions {
  return {
    prompt: [{ role: "user" as const, content: [{ type: "text" as const, text }] }],
  };
}

const sampleToolCall = {
  toolCallId: "call-1",
  toolName: "get_weather",
  input: JSON.stringify({ city: "Honolulu" }),
};

describe("callModel", () => {
  it("returns text content and calls onTextDelta", async () => {
    const model = createEchoModel();
    const deltas: string[] = [];

    const result = await callModel(model, userPrompt("hello"), (t) => deltas.push(t));

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toEqual({ type: "text", text: "hello" });
    expect(deltas).toContain("hello");
    expect(result.usage.inputTokens.total).toBeGreaterThan(0);
    expect(result.usage.outputTokens.total).toBeGreaterThan(0);
    expect(result.finishReason.unified).toBe("stop");
  });

  it("returns tool call content", async () => {
    const model = createEchoModel({
      responses: [{ toolCalls: [sampleToolCall] }],
    });
    const deltas: string[] = [];

    const result = await callModel(model, userPrompt("call tool"), (t) => deltas.push(t));

    const toolBlock = result.content.find((c) => c.type === "tool-call");
    expect(toolBlock).toBeDefined();
    expect(toolBlock).toMatchObject({
      type: "tool-call",
      toolCallId: "call-1",
      toolName: "get_weather",
      input: JSON.stringify({ city: "Honolulu" }),
    });
    expect(result.finishReason.unified).toBe("tool-calls");
  });

  it("handles mixed text and tool call response", async () => {
    const model = createEchoModel({
      responses: [{ text: "thinking aloud", toolCalls: [sampleToolCall] }],
    });
    const deltas: string[] = [];

    const result = await callModel(model, userPrompt("mixed"), (t) => deltas.push(t));

    const textBlock = result.content.find((c) => c.type === "text");
    const toolBlock = result.content.find((c) => c.type === "tool-call");
    expect(textBlock).toEqual({ type: "text", text: "thinking aloud" });
    expect(toolBlock).toBeDefined();
    expect(deltas).toContain("thinking aloud");
  });

  it("accumulates text deltas into one content block", async () => {
    const model = createEchoModel();
    const deltas: string[] = [];

    const result = await callModel(model, userPrompt("accumulate"), (t) => deltas.push(t));

    // The echo model emits one delta per text block; callModel should produce exactly one text content block
    const textBlocks = result.content.filter((c) => c.type === "text");
    expect(textBlocks).toHaveLength(1);
    expect(textBlocks[0]).toEqual({ type: "text", text: "accumulate" });
  });

  it("emits tool-input start/end callbacks before the tool-call block", async () => {
    const model = createEchoModel({
      responses: [{ text: "preface", toolCalls: [sampleToolCall] }],
    });
    const events: string[] = [];

    await callModel(
      model,
      userPrompt("prep"),
      (t) => events.push(`text:${t}`),
      undefined,
      (id, name) => events.push(`prep-start:${id}:${name}`),
      (id) => events.push(`prep-end:${id}`),
    );

    // Tool-input start fires once per tool, with the tool name already known
    // (this is what lets the UI show "Calling X…" before execution begins).
    // Per-char tool-input-delta is intentionally swallowed in stream.ts —
    // verify by asserting only one start and one end event for this tool.
    const startEvents = events.filter((e) => e.startsWith("prep-start:"));
    const endEvents = events.filter((e) => e.startsWith("prep-end:"));
    expect(startEvents).toEqual([
      `prep-start:${sampleToolCall.toolCallId}:${sampleToolCall.toolName}`,
    ]);
    expect(endEvents).toEqual([`prep-end:${sampleToolCall.toolCallId}`]);

    // Order: text deltas precede prep-start (text emitted before tool-use
    // block in this fixture); prep-end precedes nothing relevant for this test
    // but must precede the assembled tool-call returned in result.content.
    const textIdx = events.indexOf("text:preface");
    const startIdx = events.indexOf(startEvents[0]);
    const endIdx = events.indexOf(endEvents[0]);
    expect(textIdx).toBeLessThan(startIdx);
    expect(startIdx).toBeLessThan(endIdx);
  });

  it("does not invoke tool-input callbacks for text-only responses", async () => {
    const model = createEchoModel();
    let starts = 0;
    let ends = 0;

    await callModel(
      model,
      userPrompt("no tools"),
      () => {},
      undefined,
      () => {
        starts++;
      },
      () => {
        ends++;
      },
    );

    expect(starts).toBe(0);
    expect(ends).toBe(0);
  });

  it("extracts nested usage structure", async () => {
    const model = createEchoModel();

    const result = await callModel(model, userPrompt("usage test"), () => {});

    expect(result.usage.inputTokens).toBeDefined();
    expect(result.usage.inputTokens.total).toBeGreaterThan(0);
    expect(result.usage.outputTokens).toBeDefined();
    expect(result.usage.outputTokens.total).toBeGreaterThan(0);
    // Verify nested fields exist (even if undefined)
    expect("noCache" in result.usage.inputTokens).toBe(true);
    expect("cacheRead" in result.usage.inputTokens).toBe(true);
    expect("text" in result.usage.outputTokens).toBe(true);
    expect("reasoning" in result.usage.outputTokens).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Stream idle watchdog
// ---------------------------------------------------------------------------

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

/**
 * Minimal LanguageModelV4 whose per-call stream is scripted by the caller.
 * Each function produces the stream for one `doStream` invocation (the last
 * entry repeats) and receives the abortSignal so it can mirror a provider
 * aborting the underlying fetch.
 */
function scriptedModel(
  scripts: Array<(signal: AbortSignal | undefined) => ReadableStream<LanguageModelV4StreamPart>>,
): LanguageModelV4 {
  let call = 0;
  return {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test-1",
    supportedUrls: {},
    async doGenerate() {
      throw new Error("doGenerate not used in these tests");
    },
    async doStream(options) {
      const script = scripts[Math.min(call, scripts.length - 1)];
      call += 1;
      return { stream: script(options.abortSignal) };
    },
  };
}

/** Opens then never progresses; errors when its signal aborts (mirrors the
 *  AI SDK aborting the fetch on `abortSignal`). */
function stallingStream(
  signal: AbortSignal | undefined,
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      const fail = () =>
        controller.error(signal?.reason ?? new DOMException("aborted", "AbortError"));
      if (signal?.aborted) fail();
      else signal?.addEventListener("abort", fail, { once: true });
    },
  });
}

/** A complete, healthy single-shot text stream. */
function textStream(text: string): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "t0" });
      controller.enqueue({ type: "text-delta", id: "t0", delta: text });
      controller.enqueue({ type: "text-end", id: "t0" });
      controller.enqueue({
        type: "finish",
        usage: USAGE,
        finishReason: { unified: "stop", raw: undefined },
      });
      controller.close();
    },
  });
}

/** Text stream paced so each inter-part gap is `gapMs`. Total duration exceeds
 *  the idle window, but no single gap does — exercises the idle reset. */
function pacedStream(deltas: number, gapMs: number): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "t0" });
      let i = 0;
      const tick = () => {
        if (i < deltas) {
          controller.enqueue({ type: "text-delta", id: "t0", delta: "x" });
          i += 1;
          setTimeout(tick, gapMs);
        } else {
          controller.enqueue({ type: "text-end", id: "t0" });
          controller.enqueue({
            type: "finish",
            usage: USAGE,
            finishReason: { unified: "stop", raw: undefined },
          });
          controller.close();
        }
      };
      setTimeout(tick, gapMs);
    },
  });
}

/** Emits stream-start + one text-delta, then hangs — a stall AFTER output has
 *  begun. Errors when its signal aborts. */
function partialThenStallStream(
  signal: AbortSignal | undefined,
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "t0" });
      controller.enqueue({ type: "text-delta", id: "t0", delta: "partial" });
      const fail = () =>
        controller.error(signal?.reason ?? new DOMException("aborted", "AbortError"));
      if (signal?.aborted) fail();
      else signal?.addEventListener("abort", fail, { once: true });
    },
  });
}

/** Model whose `doStream()` never resolves until the call is aborted — mirrors
 *  a connect / first-chunk hang (providers like Anthropic don't resolve
 *  doStream until the first SSE event arrives). */
function hangingDoStreamModel(): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test-1",
    supportedUrls: {},
    async doGenerate() {
      throw new Error("doGenerate not used in these tests");
    },
    async doStream(options) {
      const signal = options.abortSignal;
      await new Promise<never>((_, reject) => {
        const fail = () => reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
        if (signal?.aborted) fail();
        else signal?.addEventListener("abort", fail, { once: true });
      });
      throw new Error("unreachable");
    },
  };
}

describe("callModel — stream idle watchdog", () => {
  it("throws a RETRYABLE stall when the stream never produces output", async () => {
    const model = scriptedModel([stallingStream]);
    const started = Date.now();
    const err = await callModel(model, userPrompt("x"), () => {}, undefined, undefined, undefined, {
      firstContentMs: 50,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ModelStreamStallError);
    expect((err as ModelStreamStallError).retryable).toBe(true);
    // Fired on the first-content deadline, not the (absent) run wall clock.
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("bounds a doStream() connect/first-chunk hang (armed before doStream)", async () => {
    // The provider's doStream doesn't resolve until the first SSE event; a hang
    // there must still be caught by the first-content deadline, retryable.
    const err = await callModel(
      hangingDoStreamModel(),
      userPrompt("x"),
      () => {},
      undefined,
      undefined,
      undefined,
      { firstContentMs: 50 },
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ModelStreamStallError);
    expect((err as ModelStreamStallError).retryable).toBe(true);
  });

  it("throws a NON-retryable stall when output already began (no delta re-stream)", async () => {
    // A stall after the first token is not retried: deltas are already on the
    // wire, and re-issuing would double-render them on the client.
    const deltas: string[] = [];
    const err = await callModel(
      scriptedModel([partialThenStallStream]),
      userPrompt("x"),
      (t) => deltas.push(t),
      undefined,
      undefined,
      undefined,
      { firstContentMs: 10_000, idleMs: 50 }, // idle governs once output starts
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ModelStreamStallError);
    expect((err as ModelStreamStallError).retryable).toBe(false);
    expect(deltas).toEqual(["partial"]); // the partial delta did stream
  });

  it("does NOT trip on a healthy but slow stream (idle resets per part)", async () => {
    // 5 deltas 30ms apart (~150ms total) against a 100ms idle window: total
    // duration exceeds idle, but every gap is under it. A total-call timeout
    // would wrongly kill this; the per-part idle must not.
    const model = scriptedModel([() => pacedStream(5, 30)]);
    const result = await callModel(
      model,
      userPrompt("x"),
      () => {},
      undefined,
      undefined,
      undefined,
      { firstContentMs: 10_000, idleMs: 100 },
    );
    expect(result.finishReason.unified).toBe("stop");
    expect(result.content).toEqual([{ type: "text", text: "xxxxx" }]);
  });

  it("propagates a run-level abort as-is, not as a stall", async () => {
    const model = scriptedModel([stallingStream]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const err = await callModel(
      model,
      { ...userPrompt("x"), abortSignal: controller.signal },
      () => {},
      undefined,
      undefined,
      undefined,
      { firstContentMs: 10_000 }, // deadline far beyond the abort, so it can't win the race
    ).catch((e) => e);
    expect(err).not.toBeInstanceOf(ModelStreamStallError);
    expect(controller.signal.aborted).toBe(true);
  });

  it("recovers via withRetry: pre-output stall on the first call, succeed on the retry", async () => {
    const model = scriptedModel([stallingStream, () => textStream("recovered")]);
    const result = await withRetry(
      () =>
        callModel(model, userPrompt("x"), () => {}, undefined, undefined, undefined, {
          firstContentMs: 50,
        }),
      3,
      0,
    );
    expect(result.content).toEqual([{ type: "text", text: "recovered" }]);
  });
});

// ---------------------------------------------------------------------------
// Time-to-first-token (TTFT)
// ---------------------------------------------------------------------------

/** stream-start then finish, with NO output part — an empty completion. */
function noOutputStream(): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({
        type: "finish",
        usage: USAGE,
        finishReason: { unified: "stop", raw: undefined },
      });
      controller.close();
    },
  });
}

/** First text-delta immediately, then a `gapMs` pause before the rest finishes.
 *  TTFT (first output) is near-zero; the LAST output part lands ~gapMs later — so
 *  a large ttft would prove the metric captured the wrong (last) part. */
function fastFirstThenGapStream(gapMs: number): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "t0" });
      controller.enqueue({ type: "text-delta", id: "t0", delta: "a" });
      setTimeout(() => {
        controller.enqueue({ type: "text-delta", id: "t0", delta: "b" });
        controller.enqueue({ type: "text-end", id: "t0" });
        controller.enqueue({
          type: "finish",
          usage: USAGE,
          finishReason: { unified: "stop", raw: undefined },
        });
        controller.close();
      }, gapMs);
    },
  });
}

/** Reasoning (thinking) tokens precede any text — the reasoning-heavy shape whose
 *  long decode is exactly what TTFT must see past. */
function reasoningFirstStream(): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "reasoning-start", id: "r0" });
      controller.enqueue({ type: "reasoning-delta", id: "r0", delta: "thinking" });
      controller.enqueue({ type: "reasoning-end", id: "r0" });
      controller.enqueue({ type: "text-start", id: "t0" });
      controller.enqueue({ type: "text-delta", id: "t0", delta: "answer" });
      controller.enqueue({ type: "text-end", id: "t0" });
      controller.enqueue({
        type: "finish",
        usage: USAGE,
        finishReason: { unified: "stop", raw: undefined },
      });
      controller.close();
    },
  });
}

describe("callModel — time-to-first-token", () => {
  it("sets ttftMs on a text response", async () => {
    const result = await callModel(
      scriptedModel([() => textStream("hi")]),
      userPrompt("x"),
      () => {},
    );
    expect(typeof result.ttftMs).toBe("number");
    expect(result.ttftMs as number).toBeGreaterThanOrEqual(0);
  });

  it("measures the FIRST output part, not the last (regression: no inversion)", async () => {
    const gapMs = 200;
    const started = Date.now();
    const result = await callModel(
      scriptedModel([() => fastFirstThenGapStream(gapMs)]),
      userPrompt("x"),
      () => {},
    );
    const total = Date.now() - started;
    // The stream genuinely spanned the gap (so the next assertion is meaningful)...
    expect(total).toBeGreaterThanOrEqual(gapMs * 0.7);
    // ...yet TTFT is the FIRST token, well before the last output part at ~gapMs.
    // If it captured the last part, ttft would be ≈gapMs.
    expect(result.ttftMs).toBeDefined();
    expect(result.ttftMs as number).toBeLessThan(gapMs * 0.5);
  });

  it("leaves ttftMs undefined when the stream emits no output part", async () => {
    const result = await callModel(scriptedModel([noOutputStream]), userPrompt("x"), () => {});
    expect(result.content).toHaveLength(0);
    expect(result.ttftMs).toBeUndefined();
  });

  it("sets ttftMs on a reasoning-first response (first output is a reasoning delta)", async () => {
    const result = await callModel(
      scriptedModel([reasoningFirstStream]),
      userPrompt("x"),
      () => {},
    );
    expect(typeof result.ttftMs).toBe("number");
  });

  it("sets ttftMs for a tool-only response (first output is tool-input-start)", async () => {
    const model = createEchoModel({ responses: [{ toolCalls: [sampleToolCall] }] });
    const result = await callModel(model, userPrompt("call tool"), () => {});
    expect(typeof result.ttftMs).toBe("number");
  });
});

// ---------------------------------------------------------------------------
// Raw (provider-native) finish reason
// ---------------------------------------------------------------------------

/** A text stream whose finish part carries the given unified + raw reason. */
function finishStream(
  unified: "stop" | "other",
  raw: string | undefined,
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "t0" });
      controller.enqueue({ type: "text-delta", id: "t0", delta: "hi" });
      controller.enqueue({ type: "text-end", id: "t0" });
      controller.enqueue({ type: "finish", usage: USAGE, finishReason: { unified, raw } });
      controller.close();
    },
  });
}

/** A text stream that closes without ever sending a finish part. */
function noFinishStream(): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "t0" });
      controller.enqueue({ type: "text-delta", id: "t0", delta: "hi" });
      controller.enqueue({ type: "text-end", id: "t0" });
      controller.close();
    },
  });
}

describe("callModel — raw finish reason", () => {
  it("passes the provider's raw stop reason through alongside the unified one", async () => {
    const result = await callModel(
      scriptedModel([() => finishStream("other", "compaction")]),
      userPrompt("x"),
      () => {},
    );
    expect(result.finishReason).toEqual({ unified: "other", raw: "compaction" });
  });

  it("marks a stream that ended with no finish part distinctly from a provider value", async () => {
    const result = await callModel(scriptedModel([noFinishStream]), userPrompt("x"), () => {});
    expect(result.finishReason).toEqual({ unified: "other", raw: NO_FINISH_PART_RAW });
    expect(NO_FINISH_PART_RAW).toBe("no_finish_part");
  });

  it("keeps raw undefined when the finish part reports none", async () => {
    const result = await callModel(
      scriptedModel([() => finishStream("stop", undefined)]),
      userPrompt("x"),
      () => {},
    );
    expect(result.finishReason).toEqual({ unified: "stop", raw: undefined });
  });
});

// ---------------------------------------------------------------------------
// A stream cut mid-read: retried only before output reached the client
// ---------------------------------------------------------------------------

/**
 * The AI SDK's error for a response body that failed mid-read: status 200, and
 * marked retryable because a network code sits in its cause.
 */
function connectionCut(): APICallError {
  return new APICallError({
    message: "Cannot connect to API: socket closed",
    url: "https://provider.example/v1/messages",
    requestBodyValues: {},
    statusCode: 200,
    isRetryable: true,
  });
}

/**
 * Emits `deltas` text deltas, then fails with `err` once they are read. Pulled,
 * since `controller.error` discards parts still queued.
 */
function cutStream(deltas: string[], err: Error): ReadableStream<LanguageModelV4StreamPart> {
  const parts: LanguageModelV4StreamPart[] = [
    { type: "stream-start", warnings: [] },
    ...(deltas.length > 0 ? [{ type: "text-start" as const, id: "t0" }] : []),
    ...deltas.map((delta) => ({ type: "text-delta" as const, id: "t0", delta })),
  ];
  return new ReadableStream({
    pull(controller) {
      const part = parts.shift();
      if (part) controller.enqueue(part);
      else controller.error(err);
    },
  });
}

describe("callModel + withRetry — a stream cut mid-read", () => {
  it("does not re-issue a call whose output already reached the client", async () => {
    const cut = connectionCut();
    let calls = 0;
    const model = scriptedModel([
      () => {
        calls++;
        return cutStream(["partial "], cut);
      },
      () => {
        calls++;
        return textStream("again");
      },
    ]);
    const deltas: string[] = [];
    const failed = await withRetry(
      () => callModel(model, userPrompt("x"), (t) => deltas.push(t)),
      3,
      0,
    ).catch((err: unknown) => err);

    expect(calls).toBe(1);
    expect(deltas).toEqual(["partial "]);
    // The provider's error itself, its status kept for the turn's error.
    expect(failed).toBe(cut);
    expect((failed as APICallError).statusCode).toBe(200);
  });

  it("re-issues a call cut before any output", async () => {
    let calls = 0;
    const model = scriptedModel([
      () => {
        calls++;
        return cutStream([], connectionCut());
      },
      () => {
        calls++;
        return textStream("recovered");
      },
    ]);
    const result = await withRetry(() => callModel(model, userPrompt("x"), () => {}), 3, 0);

    expect(calls).toBe(2);
    expect(result.content).toEqual([{ type: "text", text: "recovered" }]);
  });
});

// ---------------------------------------------------------------------------
// Error parts inside the stream
// ---------------------------------------------------------------------------

/** Anthropic's in-stream `overloaded_error`, as its provider enqueues it. */
const overloaded = createProviderStreamError({
  message: "Overloaded",
  type: "overloaded_error",
  statusCode: 529,
  isRetryable: true,
  data: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
});

/**
 * A stream that emits `parts` in order, then closes, or stays open if
 * `keepOpen`. Records whether the consumer cancelled it, which is what closes
 * the provider's response body.
 */
function partsStream(
  parts: LanguageModelV4StreamPart[],
  opts: { keepOpen?: boolean; onCancel?: () => void } = {},
): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      if (!opts.keepOpen) controller.close();
    },
    cancel() {
      opts.onCancel?.();
    },
  });
}

const textParts: LanguageModelV4StreamPart[] = [
  { type: "text-start", id: "t0" },
  { type: "text-delta", id: "t0", delta: "hi" },
  { type: "text-end", id: "t0" },
];

const parseFailure = new TypeError("Type validation failed: unknown chunk type");

async function streamError(promise: Promise<unknown>): Promise<ModelStreamError> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ModelStreamError);
  return err as ModelStreamError;
}

describe("callModel — error parts", () => {
  it("test_provider_error_before_output_throws_with_provider_verdict", async () => {
    let cancelled = false;
    const model = scriptedModel([
      () =>
        partsStream(
          [
            { type: "stream-start", warnings: [] },
            { type: "error", error: overloaded },
          ],
          {
            keepOpen: true,
            onCancel: () => {
              cancelled = true;
            },
          },
        ),
    ]);
    const err = await streamError(callModel(model, userPrompt("x"), () => {}));
    expect(err.message).toBe("Overloaded");
    expect(err.statusCode).toBe(529);
    expect(err.isRetryable).toBe(true);
    // Left for withRetry to classify from the provider's verdict.
    expect(err.retryable).toBeUndefined();
    expect(err.cause).toBe(overloaded);
    expect(cancelled).toBe(true);
  });

  it("test_provider_error_before_output_is_retried_by_withRetry", async () => {
    const model = scriptedModel([
      () =>
        partsStream([
          { type: "stream-start", warnings: [] },
          { type: "error", error: overloaded },
        ]),
      () => textStream("recovered"),
    ]);
    const result = await withRetry(() => callModel(model, userPrompt("x"), () => {}), 3, 0);
    expect(result.content).toEqual([{ type: "text", text: "recovered" }]);
  });

  it("test_provider_error_after_output_is_not_retried", async () => {
    let calls = 0;
    const deltas: string[] = [];
    const model = scriptedModel([
      () => {
        calls++;
        return partsStream([...textParts.slice(0, 2), { type: "error", error: overloaded }]);
      },
      () => {
        calls++;
        return textStream("again");
      },
    ]);
    const err = await streamError(
      withRetry(() => callModel(model, userPrompt("x"), (d) => deltas.push(d)), 3, 0),
    );
    expect(err.retryable).toBe(false);
    expect(err.statusCode).toBe(529);
    expect(calls).toBe(1);
    expect(deltas).toEqual(["hi"]);
  });

  it("test_provider_error_reaches_the_turn_error_with_its_status", async () => {
    const model = scriptedModel([
      () => partsStream([...textParts.slice(0, 2), { type: "error", error: overloaded }]),
    ]);
    const err = await streamError(callModel(model, userPrompt("x"), () => {}));
    const usage = { calls: [], total: { inputTokens: 0, outputTokens: 0 } };
    const failed = modelCallError(err, usage, []);
    expect(failed?.message).toContain("model call failed with status 529: Overloaded");
  });

  it("test_parse_failure_then_clean_finish_returns_the_turn", async () => {
    const model = scriptedModel([
      () =>
        partsStream([
          { type: "error", error: parseFailure },
          ...textParts,
          { type: "finish", usage: USAGE, finishReason: { unified: "stop", raw: "end_turn" } },
        ]),
    ]);
    const result = await callModel(model, userPrompt("x"), () => {});
    expect(result.content).toEqual([{ type: "text", text: "hi" }]);
    expect(result.finishReason).toEqual({ unified: "stop", raw: "end_turn" });
  });

  it("test_parse_failure_before_output_without_clean_finish_throws", async () => {
    const endings: Array<LanguageModelV4StreamPart[]> = [
      [],
      [{ type: "finish", usage: USAGE, finishReason: { unified: "error", raw: undefined } }],
      // The SDK's default finish when the provider never saw a stop reason.
      [{ type: "finish", usage: USAGE, finishReason: { unified: "other", raw: undefined } }],
    ];
    for (const ending of endings) {
      const model = scriptedModel([
        () => partsStream([{ type: "error", error: parseFailure }, ...ending]),
      ]);
      const err = await streamError(callModel(model, userPrompt("x"), () => {}));
      expect(err.cause).toBe(parseFailure);
      expect(err.retryable).toBeUndefined();
    }
  });

  it("test_parse_failure_after_output_without_clean_finish_throws_not_retryable", async () => {
    // Anthropic drops every chunk after an out-of-order `message_start`, so the
    // stream ends with no finish once output went out.
    const endings: Array<LanguageModelV4StreamPart[]> = [
      [],
      [{ type: "finish", usage: USAGE, finishReason: { unified: "error", raw: undefined } }],
    ];
    for (const ending of endings) {
      let calls = 0;
      const model = scriptedModel([
        () => {
          calls++;
          return partsStream([...textParts, { type: "error", error: parseFailure }, ...ending]);
        },
      ]);
      const err = await streamError(
        withRetry(() => callModel(model, userPrompt("x"), () => {}), 3, 0),
      );
      expect(err.cause).toBe(parseFailure);
      expect(err.retryable).toBe(false);
      expect(calls).toBe(1);
    }
  });

  it("test_parse_failure_after_output_then_clean_finish_returns_the_turn", async () => {
    const model = scriptedModel([
      () =>
        partsStream([
          ...textParts,
          { type: "error", error: parseFailure },
          { type: "finish", usage: USAGE, finishReason: { unified: "stop", raw: "end_turn" } },
        ]),
    ]);
    const result = await callModel(model, userPrompt("x"), () => {});
    expect(result.content).toEqual([{ type: "text", text: "hi" }]);
    expect(result.usage).toEqual(USAGE);
  });
});

/** One Anthropic SSE event in its wire format. */
function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const MESSAGE_START = sse("message_start", {
  type: "message_start",
  message: {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-5",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 1 },
  },
});

const OVERLOADED = sse("error", {
  type: "error",
  error: { type: "overloaded_error", message: "Overloaded" },
});

/** A complete Anthropic text reply. */
const REPLY = [
  MESSAGE_START,
  sse("content_block_start", {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  }),
  sse("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "recovered" },
  }),
  sse("content_block_stop", { type: "content_block_stop", index: 0 }),
  sse("message_delta", {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 2 },
  }),
  sse("message_stop", { type: "message_stop" }),
].join("");

describe("callModel + @ai-sdk/anthropic — overloaded_error sent inside the stream", () => {
  it("test_anthropic_in_stream_overload_is_retried_not_returned_as_a_turn", async () => {
    const bodies = [MESSAGE_START + OVERLOADED, REPLY];
    let requests = 0;
    const fetch = async () => {
      const body = bodies[Math.min(requests, bodies.length - 1)];
      requests++;
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const model = createAnthropic({
      apiKey: "test-key",
      fetch: fetch as unknown as typeof globalThis.fetch,
    })("claude-sonnet-4-5");

    const result = await withRetry(() => callModel(model, userPrompt("x"), () => {}), 3, 0);

    expect(requests).toBe(2);
    expect(result.content).toEqual([{ type: "text", text: "recovered" }]);
    expect(result.finishReason.unified).toBe("stop");
  });
});

describe("callModel — reasoning block close", () => {
  function stream(parts: LanguageModelV4StreamPart[]): ReadableStream<LanguageModelV4StreamPart> {
    return new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    });
  }
  const finish: LanguageModelV4StreamPart = {
    type: "finish",
    usage: USAGE,
    finishReason: { unified: "stop", raw: undefined },
  };

  it("reports each block's merged metadata in stream order, after its deltas", async () => {
    const order: string[] = [];
    const closed: unknown[] = [];
    const parts: LanguageModelV4StreamPart[] = [
      { type: "stream-start", warnings: [] },
      { type: "reasoning-start", id: "r0" },
      { type: "reasoning-delta", id: "r0", delta: "think" },
      {
        type: "reasoning-delta",
        id: "r0",
        delta: "",
        providerMetadata: { anthropic: { signature: "sig" } },
      },
      { type: "reasoning-end", id: "r0" },
      { type: "text-start", id: "t0" },
      { type: "text-delta", id: "t0", delta: "answer" },
      { type: "text-end", id: "t0" },
      // Redacted thinking: metadata on the start, no deltas.
      {
        type: "reasoning-start",
        id: "r1",
        providerMetadata: { anthropic: { redactedData: "opaque" } },
      },
      { type: "reasoning-end", id: "r1" },
      finish,
    ];
    await callModel(
      scriptedModel([() => stream(parts)]),
      userPrompt("x"),
      (t) => order.push(`text:${t}`),
      (t) => order.push(`reasoning:${t}`),
      undefined,
      undefined,
      undefined,
      (metadata) => {
        order.push("reasoning-end");
        closed.push(metadata);
      },
    );
    expect(order).toEqual([
      "reasoning:think",
      "reasoning:",
      "reasoning-end",
      "text:answer",
      "reasoning-end",
    ]);
    expect(closed).toEqual([
      { anthropic: { signature: "sig" } },
      { anthropic: { redactedData: "opaque" } },
    ]);
  });

  it("reports a block without metadata with none", async () => {
    const closed: unknown[] = [];
    await callModel(
      scriptedModel([
        () =>
          stream([
            { type: "stream-start", warnings: [] },
            { type: "reasoning-start", id: "r0" },
            { type: "reasoning-delta", id: "r0", delta: "plain" },
            { type: "reasoning-end", id: "r0" },
            finish,
          ]),
      ]),
      userPrompt("x"),
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      (metadata) => closed.push(metadata),
    );
    expect(closed).toEqual([undefined]);
  });

  it("includes metadata that arrives on the end part", async () => {
    const closed: unknown[] = [];
    const result = await callModel(
      scriptedModel([
        () =>
          stream([
            { type: "stream-start", warnings: [] },
            { type: "reasoning-start", id: "r0", providerMetadata: { openai: { itemId: "rs_1" } } },
            { type: "reasoning-delta", id: "r0", delta: "plain" },
            {
              type: "reasoning-end",
              id: "r0",
              providerMetadata: { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc" } },
            },
            finish,
          ]),
      ]),
      userPrompt("x"),
      () => {},
      undefined,
      undefined,
      undefined,
      undefined,
      (metadata) => closed.push(metadata),
    );
    const expected = { openai: { itemId: "rs_1", reasoningEncryptedContent: "enc" } };
    expect(closed).toEqual([expected]);
    expect(result.content).toEqual([
      { type: "reasoning", text: "plain", providerMetadata: expected },
    ]);
  });
});
