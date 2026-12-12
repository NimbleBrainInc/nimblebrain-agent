import { describe, expect, test } from "bun:test";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { agentError, credentialsOf, modelCallError } from "../../src/acp/model-error.ts";
import type { TurnUsage } from "../../src/acp/session-options.ts";

const usage: TurnUsage = { calls: [], total: { inputTokens: 0, outputTokens: 0 } };

function serialized(responseBody: string, credentials: string[]): string {
  const err = Object.assign(new Error("Unauthorized"), { statusCode: 401, responseBody });
  const failed = modelCallError(err, usage, credentials);
  if (!failed) throw new Error("expected a model-call error");
  return JSON.stringify({ message: failed.message, data: failed.data });
}

describe("credential redaction in a model-call error", () => {
  test("cuts a short route credential and its bare bearer token", () => {
    const credentials = credentialsOf(
      {
        providers: {
          anthropic: {
            baseUrl: "https://gateway.example/v1",
            headers: { Authorization: "Bearer abc1234", "x-key": "k9" },
          },
        },
      },
      {},
    );
    const out = serialized("Invalid token: abc1234 (k9)", credentials);
    expect(out).not.toContain("abc1234");
    expect(out).not.toContain("k9");
  });

  test("cuts a short model key from the process environment", () => {
    const out = serialized("bad key sk-12", credentialsOf(undefined, { OPENAI_API_KEY: "sk-12" }));
    expect(out).not.toContain("sk-12");
  });

  test("leaves short values of variables only named like a credential", () => {
    const credentials = credentialsOf(undefined, { TOKENIZERS_PARALLELISM: "false" });
    expect(credentials).toEqual([]);
    expect(serialized("stream: false", credentials)).toContain("stream: false");
  });

  test("cuts an HTTP MCP server's headers and its long query values", () => {
    const credentials = credentialsOf(undefined, {}, [
      {
        type: "http",
        name: "crm",
        url: "https://mcp.example/mcp?format=json&key=query-secret-1",
        headers: [{ name: "Authorization", value: "Bearer h1" }],
      },
    ]);
    const out = serialized("refused h1 at ?format=json&key=query-secret-1", credentials);
    expect(out).not.toContain("h1");
    expect(out).not.toContain("query-secret-1");
    expect(out).toContain("format=json");
  });

  test("cuts a percent-encoded MCP query value in both forms", () => {
    const credentials = credentialsOf(undefined, {}, [
      {
        type: "http",
        name: "crm",
        url: "https://mcp.example/mcp?key=secret%2Fvalue%2B123",
        headers: [],
      },
    ]);
    const failed = agentError(
      new Error("HTTP 500 at https://mcp.example/mcp?key=secret%2Fvalue%2B123 (secret/value+123)"),
      credentials,
    );
    expect(failed.message).not.toContain("secret%2Fvalue%2B123");
    expect(failed.message).not.toContain("secret/value+123");
  });
});

describe("a failure that is not a model call", () => {
  test("carries its own message with every credential cut, and no uncut details", () => {
    const failed = agentError(
      new Error("boom with sk-12"),
      credentialsOf(undefined, { A_API_KEY: "sk-12" }),
    );
    expect(failed.message).toBe("Internal error: boom with [redacted]");
    expect(failed.data).toBeUndefined();
  });

  test("passes an ACP error through as it is", () => {
    const refused = acp.RequestError.invalidParams(undefined, "unknown session");
    expect(agentError(refused, [])).toBe(refused);
  });
});
