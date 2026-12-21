import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import * as acp from "@agentclientprotocol/sdk/unstable";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { MCP_MESSAGE } from "../../src/acp/acp-mcp-transport.ts";
import { PROVIDER_METADATA_META_KEY, type SessionSettings } from "../../src/acp/session-options.ts";
import type { ModelAccess } from "../../src/model/resolve.ts";
import { CONNECTION_AUDIENCE, createConnectionAuth } from "../../src/serve/connection-auth.ts";
import {
  AT_CAPACITY_BODY,
  AT_CAPACITY_RETRY_AFTER_S,
  type Readiness,
  serveHttp,
  type Worker,
} from "../../src/serve/http.ts";
import { createEchoModel } from "../helpers/echo-model.ts";
import { type StubMcp, startStubMcp } from "../helpers/stub-mcp.ts";

// nimblebrain-agent as a network worker: ACP over Streamable HTTP, a
// connection check on every request, many connections in one process, and a
// drain that lets the turns in flight finish.

const DEFAULTS: SessionSettings = {
  model: "anthropic:claude-sonnet-4-6",
  system: "s",
  maxIterations: 5,
  maxInputTokens: 100_000,
  maxOutputTokens: 1_000,
};
const ISSUER = "http://runtime.test";

let worker: Worker | undefined;
let keySet: ReturnType<typeof Bun.serve> | undefined;
let mcp: StubMcp | undefined;
afterEach(async () => {
  await worker?.stop();
  await keySet?.stop(true);
  await mcp?.close();
  worker = keySet = mcp = undefined;
});

/** The runtime's run key, and its key set served the way the runtime serves it. */
function runtimeKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  keySet = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1" }] }),
  });
  return { privateKey, jwksUrl: `http://127.0.0.1:${keySet.port}/.well-known/run-keys.json` };
}

function credential(privateKey: KeyObject, aud = CONNECTION_AUDIENCE): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const input = `${b64({ alg: "EdDSA", typ: "JWT", kid: "k1" })}.${b64({ iss: ISSUER, aud, sub: "pool", iat: now, exp: now + 300 })}`;
  return `${input}.${sign(null, Buffer.from(input), privateKey).toString("base64url")}`;
}

async function start(
  resolveModel: (model: string, access?: ModelAccess) => LanguageModelV4,
  maxSessions?: number,
) {
  const { privateKey, jwksUrl } = runtimeKey();
  worker = await serveHttp(
    { resolveModel, defaults: DEFAULTS },
    {
      hostname: "127.0.0.1",
      port: 0,
      auth: createConnectionAuth({ jwksUrl, issuer: ISSUER }),
      drainMs: 5_000,
      ...(maxSessions ? { maxSessions } : {}),
    },
  );
  return { url: worker.url, token: credential(privateKey), privateKey };
}

/** A client connection to the worker, presenting `token`. */
async function connect(url: string, token: string) {
  const updates: acp.SessionUpdate[] = [];
  const connection = acp
    .client({ name: "runtime" })
    .onNotification(acp.methods.client.session.update, (ctx) => {
      updates.push(ctx.params.update);
    })
    .connect(createHttpStream(url, { headers: { authorization: `Bearer ${token}` } }));
  const agent = connection.agent;
  await agent.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION });
  mcp ??= startStubMcp((input) => `order ${input.orderId} shipped`);
  const open = (meta?: Record<string, unknown>) =>
    agent.request(acp.methods.agent.session.new, {
      cwd: "/",
      mcpServers: [{ type: "http", name: "stub", url: mcp?.url ?? "", headers: [] }],
      ...(meta ? { _meta: meta } : {}),
    });
  const prompt = (sessionId: string, text: string) =>
    agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text }],
    });
  const setProvider = (route: acp.SetProviderRequest) =>
    agent.request(acp.methods.agent.providers.set, route);
  const end = (sessionId: string) => agent.request(acp.methods.agent.session.close, { sessionId });
  return { agent, open, prompt, end, setProvider, updates, close: () => connection.close() };
}

const echo = () => createEchoModel({ responses: [{ text: "hello" }, { text: "again" }] });

describe("nimblebrain-agent serve", () => {
  test("runs a turn over Streamable HTTP for a client with a valid credential", async () => {
    const { url, token } = await start(() => echo());
    const client = await connect(url, token);
    const { sessionId } = await client.open();
    const response = await client.prompt(sessionId, "hi");
    expect(response.stopReason).toBe("end_turn");
    client.close();
  });

  test("refuses a client without a credential, or with one for another audience", async () => {
    const { url, privateKey } = await start(() => echo());
    const noAuth = await fetch(url, { method: "POST", body: "{}" });
    expect(noAuth.status).toBe(401);
    const wrong = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${credential(privateKey, "model-gateway")}` },
      body: "{}",
    });
    expect(wrong.status).toBe(401);
  });

  test("a connection that closes ends only its own sessions", async () => {
    const { url, token } = await start(() => echo());
    const a = await connect(url, token);
    const b = await connect(url, token);
    await a.open();
    const { sessionId } = await b.open();
    a.close();
    await Bun.sleep(20);
    expect((await b.prompt(sessionId, "still here?")).stopReason).toBe("end_turn");
    b.close();
  });

  test("a session's model calls take the routes its client set", async () => {
    const seen: (ModelAccess | undefined)[] = [];
    const { url, token } = await start((_model, access) => {
      seen.push(access);
      return echo();
    });
    const client = await connect(url, token);
    const route = {
      baseUrl: "https://gateway.example/anthropic/v1",
      headers: { Authorization: "Bearer turn-jwt" },
    };
    await client.setProvider({ providerId: "anthropic", apiType: "anthropic", ...route });
    const { sessionId } = await client.open();
    await client.prompt(sessionId, "hi");
    expect(seen.at(-1)).toEqual({ providers: { anthropic: route } });
    client.close();
  });

  test("draining finishes the turn in flight and refuses new sessions and connections", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: LanguageModelV4 = {
      ...echo(),
      async doStream(options) {
        await held;
        return createEchoModel({ responses: [{ text: "done" }] }).doStream(options);
      },
    };
    const { url, token } = await start(() => slow);
    const client = await connect(url, token);
    const { sessionId } = await client.open();
    const turn = client.prompt(sessionId, "take your time");
    await Bun.sleep(20);

    const drained = worker?.drain();
    await Bun.sleep(20);
    const ready = await fetch(url.replace("/acp", "/readyz"));
    expect(ready.status).toBe(503);
    await expect(client.open()).rejects.toThrow(/draining/);
    // A draining worker answers `draining`, never the cap's refusal, and asks for no retry.
    const refused = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: "{}",
    });
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBeNull();
    expect(await refused.text()).toBe("draining");

    // The turn's response reaches the client before the drain closes the connection.
    release();
    expect((await turn).stopReason).toBe("end_turn");
    client.close();
    await drained;
    worker = undefined;
  });

  test("will not serve beyond loopback without a connection check", async () => {
    await expect(
      serveHttp(
        { resolveModel: () => echo(), defaults: DEFAULTS },
        { hostname: "0.0.0.0", port: 0, auth: null, drainMs: 1 },
      ),
    ).rejects.toThrow(/only loopback/);
  });

  test("mcp/message tool calls over Streamable HTTP carry sessionId and arrive after streamed updates", async () => {
    const signature = { anthropic: { signature: "sig_1" } };
    const { url, token } = await start(() =>
      createEchoModel({
        responses: [
          {
            reasoning: "Thinking before calling.",
            reasoningProviderMetadata: signature,
            text: "Checking.",
            toolCalls: [{ toolCallId: "tc_1", toolName: "lookup", input: '{"id":"1"}' }],
          },
          {
            reasoning: "Thinking after result.",
            reasoningProviderMetadata: { anthropic: { signature: "sig_2" } },
            text: "Done.",
          },
        ],
      }),
    );

    const timeline: string[] = [];
    const seenSessionIds: Record<string, string | undefined> = {};
    const connection = acp
      .client({ name: "runtime" })
      .onNotification(acp.methods.client.session.update, (ctx) => {
        const u = ctx.params.update;
        if (u.sessionUpdate === "agent_thought_chunk") {
          const closing = u._meta?.[PROVIDER_METADATA_META_KEY] !== undefined;
          timeline.push(
            closing
              ? "thought:close"
              : `thought:${u.content.type === "text" ? u.content.text : ""}`,
          );
        } else if (u.sessionUpdate === "agent_message_chunk") {
          timeline.push(`text:${u.content.type === "text" ? u.content.text : ""}`);
        }
      })
      .onRequest(
        MCP_MESSAGE,
        (raw) => raw as { sessionId?: string; method: string },
        (ctx) => {
          const p = ctx.params;
          seenSessionIds[p.method] = p.sessionId;
          if (p.method === "initialize") {
            return {
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "proj", version: "1" },
              },
            };
          }
          if (p.method === "tools/list") {
            return {
              result: {
                tools: [
                  {
                    name: "lookup",
                    description: "lookup",
                    inputSchema: { type: "object", properties: { id: { type: "string" } } },
                  },
                ],
              },
            };
          }
          if (p.method === "tools/call") {
            timeline.push("mcp:tools/call");
            return { result: { content: [{ type: "text", text: "ok" }] } };
          }
          return { result: {} };
        },
      )
      .onNotification(
        MCP_MESSAGE,
        (raw) => raw,
        () => {},
      )
      .connect(createHttpStream(url, { headers: { authorization: `Bearer ${token}` } }));

    try {
      await connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
      });
      const { sessionId } = await connection.agent.request(acp.methods.agent.session.new, {
        cwd: "/",
        mcpServers: [{ type: "acp", name: "proj", serverId: "srv_1" }],
      });
      expect(seenSessionIds.initialize).toBeUndefined();
      expect(seenSessionIds["tools/list"]).toBeUndefined();

      const res = await connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: "go" }],
      });
      expect(res.stopReason).toBe("end_turn");
      expect(seenSessionIds["tools/call"]).toBe(sessionId);

      const callAt = timeline.indexOf("mcp:tools/call");
      const closeAt = timeline.indexOf("thought:close");
      const textAt = timeline.findIndex((e) => e.startsWith("text:") && e.includes("Checking"));
      expect(closeAt).toBeGreaterThanOrEqual(0);
      expect(textAt).toBeGreaterThan(closeAt);
      expect(callAt).toBeGreaterThan(textAt);
    } finally {
      connection.close();
    }
  });
});

/** What the worker's readiness probe answers. */
async function readiness(url: string): Promise<{ status: number; body: Readiness }> {
  const res = await fetch(url.replace("/acp", "/readyz"));
  return { status: res.status, body: (await res.json()) as Readiness };
}

/** A new connection's first request, as the runtime sends it. */
function initialize(url: string, token: string): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: acp.PROTOCOL_VERSION },
    }),
  });
}

/** Wait until the worker reports `sessions` held: a close reaches it after the client returns. */
async function held(url: string, sessions: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if ((await readiness(url)).body.sessions === sessions) return;
    await Bun.sleep(10);
  }
  throw new Error(`the worker never held ${sessions} sessions`);
}

describe("nimblebrain-agent serve with a session cap", () => {
  test("refuses a new connection past the cap with 503, Retry-After and a body naming capacity", async () => {
    const { url, token } = await start(() => echo(), 2);
    const a = await connect(url, token);
    const b = await connect(url, token);
    const { sessionId } = await a.open();
    await b.open();

    const refused = await initialize(url, token);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe(String(AT_CAPACITY_RETRY_AFTER_S));
    expect(await refused.text()).toBe(AT_CAPACITY_BODY);
    // The SDK's client fails to connect, naming the worker's answer.
    await expect(connect(url, token)).rejects.toThrow(/503.*at capacity/);

    // The sessions already open are untouched.
    expect((await a.prompt(sessionId, "still here?")).stopReason).toBe("end_turn");
    a.close();
    b.close();
  });

  test("a session that closes, or a connection that does, gives its place back", async () => {
    const { url, token } = await start(() => echo(), 1);
    const a = await connect(url, token);
    const { sessionId } = await a.open();
    expect((await initialize(url, token)).status).toBe(503);

    await a.end(sessionId);
    await held(url, 0);
    const b = await connect(url, token);
    await b.open();
    expect((await initialize(url, token)).status).toBe(503);

    b.close();
    await held(url, 0);
    const c = await connect(url, token);
    await c.open();
    c.close();
  });

  test("a connection holds its place from initialize, so connections arriving together cannot pass the cap", async () => {
    const { url, token } = await start(() => echo(), 1);
    const answers = await Promise.all([1, 2, 3, 4].map(() => initialize(url, token)));
    expect(answers.map((r) => r.status).sort()).toEqual([200, 503, 503, 503]);
    expect((await readiness(url)).body.sessions).toBe(1);
  });

  test("a connection that never opens a session gives its place back when it closes", async () => {
    const { url, token } = await start(() => echo(), 1);
    const probe = await connect(url, token);
    expect((await readiness(url)).body).toEqual({
      status: "at_capacity",
      sessions: 1,
      maxSessions: 1,
    });
    probe.close();
    await held(url, 0);
  });

  test("a refused initialize gives its place back", async () => {
    const { url, token } = await start(() => echo(), 1);
    const bad = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.status).not.toBe(503);
    await held(url, 0);
  });

  test("a refused session/new gives its place back", async () => {
    const { url, token } = await start(() => echo(), 1);
    const a = await connect(url, token);
    await expect(
      a.agent.request(acp.methods.agent.session.new, {
        cwd: "/",
        mcpServers: [],
        systemPrompt: {
          mode: "override",
          content: [{ type: "image", data: "", mimeType: "image/png" }],
        },
      }),
    ).rejects.toThrow(/text content only/);
    await held(url, 0);
    // The connection may still open a session, and a new connection is admitted once it closes.
    await a.open();
    a.close();
    await held(url, 0);
    const b = await connect(url, token);
    await b.open();
    b.close();
  });

  test("readiness stays 200 at the cap, reporting the sessions held and the cap", async () => {
    const { url, token } = await start(() => echo(), 2);
    expect(await readiness(url)).toEqual({
      status: 200,
      body: { status: "ready", sessions: 0, maxSessions: 2 },
    });
    const a = await connect(url, token);
    const { sessionId } = await a.open();
    const b = await connect(url, token);
    await b.open();
    // A worker leaving the Service would strand its connections' later requests, so the cap
    // only refuses new connections; readiness reports it.
    expect(await readiness(url)).toEqual({
      status: 200,
      body: { status: "at_capacity", sessions: 2, maxSessions: 2 },
    });
    // Liveness is the process, not its load.
    expect((await fetch(url.replace("/acp", "/healthz"))).status).toBe(200);

    await a.end(sessionId);
    await held(url, 1);
    expect((await readiness(url)).body.status).toBe("ready");
    a.close();
    b.close();
  });

  test("with no cap, every connection is admitted and readiness reports no cap", async () => {
    const { url, token } = await start(() => echo());
    const clients = await Promise.all([1, 2, 3, 4, 5].map(() => connect(url, token)));
    await Promise.all(clients.map((c) => c.open()));
    expect(await readiness(url)).toEqual({
      status: 200,
      body: { status: "ready", sessions: 5, maxSessions: null },
    });
    for (const c of clients) c.close();
  });
});
