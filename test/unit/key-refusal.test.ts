import { afterEach, describe, expect, it } from "bun:test";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { modelCallError } from "../../src/acp/model-error.ts";
import { withRetry } from "../../src/engine/retry.ts";
import { isKeyRefusal } from "../../src/model/provider-error.ts";
import { createModelResolver, type ModelAccess } from "../../src/model/resolve.ts";
import { callModel } from "../../src/model/stream.ts";

const prompt: LanguageModelV4CallOptions = {
  prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
};
const usage = { calls: [], total: { inputTokens: 0, outputTokens: 0 } };

const env = {
  ANTHROPIC_API_KEY: "test-key",
  OPENAI_API_KEY: "test-key",
  GOOGLE_GENERATIVE_AI_API_KEY: "test-key",
  XAI_API_KEY: "test-key",
  NEBIUS_API_KEY: "test-key",
  GREENPT_API_KEY: "test-key",
  CLOUDFLARE_API_KEY: "test-key",
  CLOUDFLARE_ACCOUNT_ID: "test-account",
};
const localAccess: ModelAccess = {
  providers: {
    local: { baseUrl: "http://localhost:11434/v1", headers: { Authorization: "Bearer k" } },
  },
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Every request answered with `status` and `body`; counts the requests. */
function answering(status: number, body: string, contentType = "application/json") {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(body, { status, headers: { "content-type": contentType } });
  }) as unknown as typeof fetch;
  return { calls: () => calls };
}

/** The model failure a turn on `model` reports when every call is answered with `status` and `body`. */
async function reported(model: string, status: number, body: string, contentType?: string) {
  const requests = answering(status, body, contentType);
  const resolved = createModelResolver(env)(
    model,
    model.startsWith("local:") ? localAccess : undefined,
  );
  let thrown: unknown;
  try {
    await withRetry(() => callModel(resolved, prompt, () => {}), 2, 0);
  } catch (err) {
    thrown = err;
  }
  if (thrown === undefined) throw new Error("expected the call to fail");
  const failed = modelCallError(thrown, usage, []);
  if (!failed) throw new Error("expected a model-call error");
  const failure = (failed.data as Record<string, unknown>)["nimblebrain-agent/modelError"];
  return { failure, thrown, requests: requests.calls() };
}

// Each provider's answer to a call with a key it does not accept, as the
// provider sent it to a probe with an invalid key.
const KEY_REFUSALS: [model: string, status: number, body: string, contentType?: string][] = [
  [
    "anthropic:claude-sonnet-4-5",
    401,
    '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
  ],
  [
    "openai:gpt-5",
    401,
    '{"error":{"message":"Incorrect API key provided: sk-x.","type":"invalid_request_error","code":"invalid_api_key","param":null}}',
  ],
  [
    "google:gemini-2.5-flash",
    400,
    JSON.stringify({
      error: {
        code: 400,
        message: "API key not valid. Please pass a valid API key.",
        status: "INVALID_ARGUMENT",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "API_KEY_INVALID",
            domain: "googleapis.com",
          },
        ],
      },
    }),
  ],
  [
    "xai:grok-4",
    400,
    '{"code":"invalid-argument","error":"Incorrect API key provided. You can obtain an API key from https://console.x.ai."}',
  ],
  [
    "nebius:meta-llama/Llama-3.3-70B-Instruct",
    401,
    '{"error":{"type":"invalid_request_error","message":"Couldn\'t authenticate.","param":null,"code":"unauthenticated"}}',
  ],
  ["greenpt:green-l", 401, "Unauthorized", "text/plain"],
  [
    "cloudflare:@cf/openai/gpt-oss-120b",
    401,
    '{"result":null,"success":false,"errors":[{"code":10000,"message":"Authentication error"}],"messages":[]}',
  ],
  ["local:llama3", 401, '{"error":"Unauthorized"}'],
];

describe("a provider's refusal of the call's key", () => {
  for (const [model, status, body, contentType] of KEY_REFUSALS) {
    const provider = model.slice(0, model.indexOf(":"));
    it(`test_${provider}_key_refusal_is_reported_as_auth_with_its_own_status`, async () => {
      const { failure, thrown, requests } = await reported(model, status, body, contentType);

      expect(failure).toMatchObject({ status, kind: "auth" });
      expect(isKeyRefusal(thrown)).toBe(true);
      expect(requests).toBe(1);
    });
  }
});

describe("a failure that is not a key refusal", () => {
  const NOT_KEY_REFUSALS: [model: string, status: number, body: string][] = [
    [
      "google:gemini-2.5-flash",
      400,
      '{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}',
    ],
    [
      "google:gemini-2.5-flash",
      403,
      '{"error":{"code":403,"message":"Permission denied on the service.","status":"PERMISSION_DENIED"}}',
    ],
    ["xai:grok-4", 400, '{"code":"invalid-argument","error":"Invalid request content."}'],
    ["anthropic:claude-sonnet-4-5", 403, '{"type":"error","error":{"type":"permission_error"}}'],
    ["openai:gpt-5", 404, '{"error":{"message":"The model does not exist"}}'],
  ];

  for (const [model, status, body] of NOT_KEY_REFUSALS) {
    it(`test_${model}_${status}_is_reported_without_a_kind`, async () => {
      const { failure } = await reported(model, status, body);

      expect(failure).toMatchObject({ status });
      expect(failure).not.toHaveProperty("kind");
    });
  }

  it("test_a_vendor_sdk_403_is_not_a_key_refusal", () => {
    const err = Object.assign(new Error("Forbidden"), { status: 403 });

    expect(isKeyRefusal(err)).toBe(false);
  });
});

describe("Gemini's key refusal sent inside the stream", () => {
  it("test_google_in_stream_key_refusal_is_reported_as_auth", async () => {
    const envelope = {
      error: {
        code: 400,
        message: "API key not valid. Please pass a valid API key.",
        status: "INVALID_ARGUMENT",
      },
    };
    const { failure } = await reported(
      "google:gemini-2.5-flash",
      200,
      `data: ${JSON.stringify(envelope)}\r\n\r\n`,
      "text/event-stream",
    );

    expect(failure).toMatchObject({ status: 400, kind: "auth" });
  });
});
