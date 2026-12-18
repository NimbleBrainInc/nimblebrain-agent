# nimblebrain-agent

An ACP agent runtime: an agent loop served over the Agent Client Protocol. `README.md` covers
running and embedding it. This file covers changing it.

## Build & verify

```bash
bun install
bun run check && bun run test && bun run lint
```

Every `bun` in the test path passes `--no-env-file`, so a developer's real keys never reach a test.

CI (`.github/workflows/ci.yml`) runs the same checks on every change, and on `main` pushes the
worker image (`Dockerfile`) to ECR as one linux/amd64 + linux/arm64 index, each platform built on
its own native runner (Bun is unreliable under QEMU); `release.yml` promotes that index whole on a
`v*` tag. The image's bun is
pinned by digest and must equal CI's `BUN_VERSION` (`test/unit/build-pins.test.ts`): bump both
together.

## Layout

- `src/acp/`: the agent, its session options, the MCP tool router and its MCP-over-ACP transport.
- `src/contract/`: the contract beyond ACP (`schema.ts`), which `contract/v1/contract.json` is written from.
- `src/serve/`: the network worker (`serve`): ACP over Streamable HTTP, the connection check, drain.
- `src/engine/`: the loop. `src/engine/schemas/events.ts` holds the engine's event payloads, one
  schema per event type.
- `src/model/`: the model layer; `resolve.ts` turns a `provider:model` string into a language model,
  and `catalog.ts` reads the model catalog, `catalog/v1/catalog.json`, which `catalog-build.ts`
  builds from its sources.
- `src/context/hooks.ts`, `src/conversation/`, `src/runtime/`: context management wired into the
  loop (windowing, compaction, and the budget helpers).
- `src/cli.ts`: the entry point: `acp` on stdio, `serve` over HTTP.

## Rules

- **nimblebrain-agent depends on nothing of a host.** No conversation store, no workspace, identity, permission
  or credential store, no platform tool. A host's state reaches nimblebrain-agent through ACP (its standard
  fields, such as `systemPrompt` and `providers/*`), as session options, or as MCP servers named at
  `session/new`, and nothing else.
- **A standard ACP field replaces a session option.** Where ACP has a field for something a session
  option carries, take the field, keep the option until clients have moved, then refuse the option with
  the field to use (`REPLACED_OPTIONS` in `src/acp/session-options.ts`).
- **stdout is the protocol.** Every log line goes to stderr (`src/observability/log.ts` already does).
  Never write to stdout outside the ACP stream.
- **A host's provider configuration arrives over `providers/set`, not the environment.** `local`
  (any OpenAI-compatible server) has no key, base URL variable or default endpoint: the host routes
  it, with headers only when the server takes a credential, and unrouted it refuses. The host is the
  one source of its providers' endpoints and keys; the `*_API_KEY`/`*_BASE_URL` variables are the
  standalone process's own, and a new provider gets none it does not need.
- **A credential is never logged or stored.** A provider route's headers (`providers/set`) and the
  bearer on a worker's requests live in memory for as long as they are used; a refusal logs its reason, never
  the credential.
- **The contract is generated from one definition.** What the agent takes and reports beyond ACP is
  defined in `src/contract/schema.ts` (TypeBox), and `contract/v1/contract.json` is written from it
  by `bun run emit:contract`; `test/unit/contract.test.ts` fails when the committed document is
  stale, and the build fails when a schema and the type the agent uses drift apart. A change is a
  change for every host: add fields and bump `CONTRACT_VERSION`'s minor, never repurpose one; a
  removal or a changed meaning is a new major.
- **The model catalog is generated from its sources, and every fact about a model is data.**
  `catalog/v1/catalog.json` is built by `bun run emit:catalog` from three sources in `src/model/`:
  `catalog-data.json` (models.dev, `bun run sync-models`), `catalog-nebius.json` (the Nebius
  account's listing, `NEBIUS_API_KEY=… bun run sync-nebius`) and `catalog-reasoning.json`
  (hand-maintained from probes and the providers' docs: how each model accepts a reasoning
  instruction). Never edit the document or a synced source by hand; `test/unit/catalog.test.ts`
  fails when the committed document is stale. A per-model fact (which efforts or levels a model
  takes, whether it is adaptive-only) goes in `catalog-reasoning.json`, never in a TypeScript table;
  how a requested effort becomes provider options stays in the engine. The sync excludes only a
  model that cannot work (the provider refuses it, or it is not a chat model); which working models
  an installation offers is the host's choice, made in the host.
  - **Adding a model:** run the sync, then `bun run emit:catalog`. The build refuses an Anthropic,
    OpenAI, xAI or GreenPT model that reasons and has no `reasoning` entry: measure what it accepts
    and add the entry (or `{"control": "unmeasured", "reason": "…"}` when it cannot be measured).
    A Google entry exists only where Google publishes the model's support.
  - **Changing a reasoning fact** changes what the engine sends, so change the rows of
    `test/fixtures/catalog-reasoning-lookups.json` it moves in the same change.
  - **Versions:** `CATALOG_VERSION` (`src/model/catalog-build.ts`) moves like the contract's: add a
    field or a `control` and bump the minor; remove or repurpose one and it is a new major. Models
    added or removed by a sync move neither.
- **No tools of nimblebrain-agent's own.** Tools come from the client's MCP servers, so a host decides what an
  agent may reach.
