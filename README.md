# nimblebrain-agent

An agent runtime that speaks the [Agent Client Protocol](https://agentclientprotocol.com) (ACP v1).
Any ACP client can drive it: an editor, a CLI, or a host such as NimbleBrain that owns the
conversation and hands nimblebrain-agent one turn at a time.

nimblebrain-agent runs the agent loop: it calls the model, calls the tools of the MCP servers the
client names, keeps the turn's context inside the model's window, streams what it does, and stops
when told. It keeps no conversation store, no credentials beyond the model
key it is started with (or a session's own model credential), and no tools of its own.

## Run it

```bash
bun install
ANTHROPIC_API_KEY=… bun src/cli.ts acp      # ACP on stdio; logs go to stderr
bun src/cli.ts --version
```

Point an ACP client at that command. A session runs on these defaults:

| Variable | Meaning | Default |
|---|---|---|
| `NB_AGENT_MODEL` | `provider:model`: `anthropic`, `openai`, `google`, `xai`, `nebius`, `greenpt`, `cloudflare` or `local` (below) | `anthropic:claude-sonnet-4-6` |
| `NB_AGENT_SYSTEM_PROMPT` | The system prompt | a short general one |
| `NB_AGENT_MAX_ITERATIONS` | Loop iterations per turn (at most 50) | 25 |
| `NB_AGENT_MAX_INPUT_TOKENS` | Input-token cap per model call | 500000 |
| `NB_AGENT_MAX_OUTPUT_TOKENS` | Output-token cap per model call | the model's own limit |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `XAI_API_KEY`, `NEBIUS_API_KEY`, `GREENPT_API_KEY`, `CLOUDFLARE_API_KEY` | The provider's key | none |
| `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `GOOGLE_GENERATIVE_AI_BASE_URL`, `XAI_BASE_URL`, `NEBIUS_BASE_URL`, `GREENPT_BASE_URL`, `CLOUDFLARE_BASE_URL` | Send that provider's calls to a gateway instead | the provider's |
| `CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account Workers AI runs under, which its endpoint carries; not needed with `CLOUDFLARE_BASE_URL` or a `providers/set` route | none |

`local` is any OpenAI-compatible server (Ollama, LM Studio, vLLM). It has no key, endpoint or
variable of its own: a client routes it with `providers/set` (below), and until then a `local:` model
refuses with an error naming that. Its model id is whatever the server serves (`local:llama3.2:3b`),
in the catalog or not. A model outside the catalog has no known window, so a session on one should
send `maxInputTokens` and `maxOutputTokens`: the input cap is then the whole message budget (no
per-call overhead is subtracted), and the output cap is used as given (`NB_AGENT_MAX_OUTPUT_TOKENS`,
else 16384, when the session sends none).

### As a worker

`nimblebrain-agent serve` runs it as a long-lived worker: ACP over Streamable HTTP at `/acp`, many
connections and sessions in one process, each connection with an agent of its own.

```bash
NB_AGENT_HOST=0.0.0.0 NB_AGENT_AUTH_JWKS_URL=http://runtime:27247/.well-known/run-keys.json \
  bun src/cli.ts serve
```

| Variable | Meaning | Default |
|---|---|---|
| `NB_AGENT_HOST`, `NB_AGENT_PORT` | Address to serve on | `127.0.0.1`, `8080` |
| `NB_AGENT_AUTH_JWKS_URL` | The runtime's public key set | this or `NB_AGENT_AUTH_JWKS_FILE` |
| `NB_AGENT_AUTH_JWKS_FILE` | A file holding that key set (`{"keys":[…]}`, the same shape) | this or `NB_AGENT_AUTH_JWKS_URL` |
| `NB_AGENT_AUTH_ISSUER` | The issuer the runtime's credentials must name: its public origin, compared as an origin (case, a default port and a trailing slash do not matter; a path does not start) | not checked |
| `NB_AGENT_AUTH=none` | No connection check; refused unless the host is loopback | |
| `NB_AGENT_DRAIN_MS` | Longest a drain waits for the turns in flight | 900000 |
| `NB_AGENT_MAX_SESSIONS` | Most sessions the worker holds at once (a positive integer) | no cap |

- **Connection check.** Every request carries `Authorization: Bearer <credential>`, a JWS the
  runtime signs with its run key (EdDSA): audience `acp-worker`, in date, and issuer
  `NB_AGENT_AUTH_ISSUER` when that is set. The worker verifies it against the key set, rereading it (at most every 30 seconds) for a
  key id it does not know and once the set is five minutes old, so a key rotation needs no
  restart. The key set comes from exactly one of the URL and the file; the worker refuses to start
  with both or neither. The file is reread by path, so a Kubernetes Secret mounted as a volume
  rotates keys when the Secret changes. Anything else is a 401. At start the worker logs the checks
  it runs: `connection auth: key set at <origin>, audience acp-worker, issuer <origin>` (or `not
  checked`). Only the key set URL's origin is logged, since its path or query may carry a credential.
- **Why the issuer is optional.** Only the runtime holds the private half of its key set, so a
  credential that verifies against it was signed by that runtime; the audience separates connection
  credentials from the other tokens the same key signs. A worker that reads one runtime's key set
  needs no issuer. Set `NB_AGENT_AUTH_ISSUER` as defense in depth where one key set might serve
  several issuers.
- **Session cap.** With `NB_AGENT_MAX_SESSIONS`, the worker holds at most that many sessions. A
  session holds its place from `session/new` until it closes or its connection does; a new
  connection takes its place at `initialize`, so connections that arrive together cannot pass the
  cap. At the cap, a new connection's first request is refused before anything starts: `503`,
  `Retry-After: 1`, body `at capacity`, and the socket closes, so a retry opens a new connection
  (which a load balancer may send to another worker). Requests on an open connection are never
  refused for capacity. A draining worker answers `503` `draining` instead, with no `Retry-After`.
  Without the variable there is no cap.
- **Probes.** `GET /healthz` answers while the process runs. `GET /readyz` answers `503` while the
  worker drains and `200` otherwise, at its cap too: a worker taken out of a Service strands its
  open connections, whose later requests can reach another worker. The cap refuses only new
  connections, as above. Its body reports the load, for autoscaling:
  `{"status":"ready"|"at_capacity"|"draining","sessions":3,"maxSessions":10}` (`maxSessions` is
  `null` with no cap; `sessions` counts a new connection's place until its session opens).
- **Drain.** On SIGTERM or SIGINT it refuses new connections and sessions, waits for the turns in
  flight (at most `NB_AGENT_DRAIN_MS`), then closes.

### Container image

The `Dockerfile` builds the worker: `serve` as UID 1000, on `0.0.0.0:8080`. Every commit on `main`
pushes `nimblebrain/nimblebrain-agent:<short-sha>` to ECR; a `v*` tag promotes that image to
`:vX.Y.Z` and copies it to `ghcr.io/nimblebraininc/nimblebrain-agent` (`release.yml`).

```bash
docker build -t nimblebrain-agent .
docker run -p 8080:8080 -v ./keys:/keys:ro -e NB_AGENT_AUTH_JWKS_FILE=/keys/run-keys.json \
  -e ANTHROPIC_API_KEY=… nimblebrain-agent
```

## What nimblebrain-agent does

- **Tools:** whatever the MCP servers named at `session/new` serve, and nothing else. A server is
  reached over HTTP, or over the ACP connection itself when the client declares it with the `acp`
  transport (`mcpCapabilities.acp`, the MCP-over-ACP proposal): each MCP message then travels as
  `mcp/message` on the connection, so the client opens nothing for the agent to call.
  With one server, a call to a tool name it did not list is passed to it, and its answer is what
  the model sees: the server, not its list, decides what may be called. With more than one, such a
  call fails as an unknown tool. nimblebrain-agent advertises no filesystem or terminal use, and has no built-in tools.
- **Calls of one model message:** every `tools/call` request carries
  `_meta["ai.nimblebrain/model-message-id"]`, an opaque id shared by all the calls one model message
  made and by no others. A server can use it to tell a call written before an earlier answer from
  one written after it. It is optional to read, and grants nothing.
- **The model's id for a call:** every `tools/call` request also carries
  `_meta["ai.nimblebrain/tool-call-id"]`, the tool-use id the model gave that call, which is the id
  the agent's history holds for it. A host that records the call under this id can replay it as the
  model wrote it, so the next prompt repeats the last one and hits the provider's cache. It is
  optional to read, and grants nothing.
- **Repeat guard:** a tool that makes no progress several times in a row stays listed, and only a
  repeat of the input it got stuck on is refused. A different input, or another tool, still runs;
  `maxIterations` ends a turn that keeps going (`src/engine/supervisor.ts`).
- **Context:** each model call's history is windowed to the call's budget, and a turn that
  outgrows it folds older history into a summary, written by the session's model unless the
  session names another or turns the fold off (`compaction`). The summary's usage is part of the
  turn's usage.
- **Streaming:** message text as `agent_message_chunk`, reasoning as `agent_thought_chunk`, and each
  tool call as `tool_call` / `tool_call_update`. Every message and thought chunk carries ACP's
  `messageId`: the id of the model message it belongs to, the same id that message's `tools/call`
  requests carry as `ai.nimblebrain/model-message-id`.
- **Reasoning metadata:** a reasoning block the provider signed or redacted ends with one more
  `agent_thought_chunk`, with empty text and `_meta["ai.nimblebrain/provider-metadata"]`, the
  block's provider metadata (an Anthropic signature or redacted data, OpenAI encrypted content),
  passed through as the provider sent it. It comes after the block's last delta and before
  anything the model wrote after the block, including its tool calls. A block without metadata
  closes with no such chunk. A host that keeps the conversation records it on the reasoning, so a
  later prompt replays the block as the model wrote it. It is optional to read, and grants nothing.
- **Cancellation:** `session/cancel` stops the turn, including a tool call in flight; the turn
  answers `cancelled`, with the usage of the model calls that finished before the cancel.
- **Multi-turn:** a session keeps its own history across prompts.

## Standard ACP fields

nimblebrain-agent takes these ACP fields (both unstable in the spec) and advertises them at `initialize`:

- **`systemPrompt` on `session/new`** (`sessionCapabilities.systemPrompt`, append and override).
  `override` replaces nimblebrain-agent's own prompt; `append` adds to it. Text content only.
- **`providers/list`, `providers/set`, `providers/disable`** (`agentCapabilities.providers`). Every
  provider is listed with its protocol (`anthropic`, `openai`, or `gemini` for Google; xAI, Nebius,
  GreenPT, Cloudflare and `local` speak `openai`) and where its calls go now; a provider with nowhere to
  go (disabled, or `local` before a route is set) lists `current: null`. `providers/set` sends that provider's calls to
  `baseUrl` with exactly `headers`, and never with the worker's own key; empty headers send no
  authorization. `providers/disable` makes the provider refuse calls. The configuration belongs to the
  connection (`serve` gives each connection an agent of its own) and reaches the sessions opened after it.
  A host whose gateway issues a credential per turn sets each provider to the gateway with the credential
  in `headers`. Headers are held in memory and never listed or logged.

## Session options

A client that owns the conversation can hand nimblebrain-agent the turn's context on `session/new`. Every field
is optional; what is left out comes from the defaults above.

```jsonc
"_meta": {
  "nimblebrain-agent/session": {
    "history": "…",             // prior messages, oldest first (below)
    "model": "anthropic:claude-sonnet-4-6",
    "maxIterations": 25,
    "maxInputTokens": 200000,
    "maxOutputTokens": 8192,
    "runTokenGrant": 120000,      // input + output tokens the session's model calls may spend (below)
    "thinking": { "mode": "effort", "effort": "medium", "source": "config" },
    "compaction": { "model": "anthropic:claude-haiku-4-5" }  // or false: never fold
  }
}
```

The system prompt and model access go by ACP's own fields (above). A session that still sends
`system`, `modelCredential`, `modelEndpoint` or `modelEndpoints` is refused with the field to use.

`runTokenGrant` is for a host whose gateway holds the session to a grant of tokens: every model
call of the session counts against it, input and output, its mid-turn summaries included. The agent
sends each call with its output clamped to what the grant has left, adds the final-step reminder to
the call before the one the grant could not pay for, so the model writes its answer, and ends the
turn with stop reason `spend_limit` instead of sending a call that would pass it. A summary is held
to the grant the same way: clamped to what is left, and skipped, with older history windowed out
instead, when the grant cannot pay for it. The gateway's own
refusal stays the backstop: a call's input is projected before it is sent, and can come in larger.

`history` is a JSON array of [AI SDK](https://ai-sdk.dev) `LanguageModelV4Message`s, with a file
part's bytes written as `{ "__nb_agent_bytes": "<base64>" }`. The turn's own message is the
`session/prompt` content.

A `session/prompt` response carries in `_meta`:

- `"nimblebrain-agent/stopReason"`: nimblebrain-agent's own stop reason (for example
  `max_input_tokens`), finer than ACP's `stopReason`.
- `"nimblebrain-agent/usage"`: every model call of the turn in the order it finished, each as
  `{ model, purpose: "turn" | "summary", usage, llmMs }`, and their `total`. `llmMs` is the
  call's wall time in milliseconds, its retries included. `usage` is a
  `TokenUsage` (`src/usage/types.ts`), which keeps what ACP's `usage` drops: the 1-hour share of cache writes, and the
  per-call split that tiered prices are computed from. A cancelled turn reports the calls that
  finished before the cancel; a call the cancel cut off reported no usage and is not listed.

A turn that fails on a model call (an error with an HTTP status, whether the provider answered with
it or sent it inside the stream, as Anthropic does with `overloaded_error`) answers `session/prompt` with a
JSON-RPC internal error (`-32603`), message `Internal error: model call failed with status <status>:
<reason>`, whose `data` carries:

- `"nimblebrain-agent/modelError"`: `{ status, reason?, kind? }`, the call's HTTP status and the
  provider's reason: the body it answered with, else the error's message, at most 500 characters.
  Every credential the agent holds (a route's headers, the process's keys) is cut from it. `kind` is
  `"auth"` when the endpoint refused the call's key, in whichever form its provider refuses one
  (a 401 from most, a 400 from Gemini and xAI), so a host reads one signal for every provider and
  needs no provider's error format. A host reads a `kind` it does not know as none.
- `"nimblebrain-agent/usage"`: the usage of the turn's model calls before the failed one, in the
  shape above.

Any other failure of `session/prompt` or `session/new` (a model nimblebrain-agent has no provider for,
an MCP server it cannot reach) is a JSON-RPC internal error whose message says why: `Internal error:
<the error's message>`, at most 500 characters, with every credential the agent holds cut from it (a
route's headers, an HTTP MCP server's headers and query values, the process's keys). A failed turn's
`data` carries `"nimblebrain-agent/usage"` as above; a failed `session/new` has no `data`.

## The contract

Everything above that is not ACP (the session options, the turn report, the model error, the
`_meta` keys on tool calls, on a closing reasoning chunk and on the tool results a host answers) is
one JSON Schema document: [`contract/v1/contract.json`](contract/v1/contract.json). Its `locations`
say where each definition travels and who sends it. A host validates what it reads against it and
what it sends; the agent checks the session options it is sent and refuses one that does not match,
naming where. A session option the document does not name is ignored, so a newer host can send one.

The agent announces the contract's version on `initialize`, as
`_meta["nimblebrain-agent/contract"]` (`"1.1"`). A minor version only adds: a new optional field, a
new location. A major version removes or repurposes a field, so a host built for another major
should refuse the agent before it opens a session.

## The catalog

The agent's model catalog is published as data: [`catalog/v1/catalog.json`](catalog/v1/catalog.json).
For each provider's models it records the context and output limits, the cost (with any
prompt-length rate cards), capabilities, modalities, deprecation, and `reasoning`: how the model
accepts a reasoning instruction (an effort tier, a thinking level, a token budget, adaptive only,
fixed, or unmeasured). The engine reads it for how a model behaves. A host reads its own copy to
price usage, size runs and list models, and filters it to the models an installation offers.

The document is generated from its sources (`bun run emit:catalog`) and names its `version`
(`"1.0"`). A minor version only adds: a field, a `control`, a provider. A major version removes or
repurposes one. Models come and go with every sync without moving the version.

## Embedding

`createAgent({ resolveModel, defaults })` (`src/acp/agent.ts`) returns an ACP agent app to
connect to any stream, or directly to an ACP client in the same process.

## Development

```bash
bun run check        # typecheck src and tests
bun run test         # unit and integration tests (no network, no key)
bun run lint
bun run check:catalog  # the committed catalog document is current
```

Changing it: `AGENTS.md`.

## License

Apache-2.0
