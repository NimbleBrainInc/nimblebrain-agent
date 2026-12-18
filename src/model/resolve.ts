/**
 * nimblebrain-agent's model resolution: a `provider:model` string to a language model,
 * keyed from the environment the process was given.
 *
 * Each provider takes its key from its usual variable and an optional base
 * URL, so a host can point nimblebrain-agent at a gateway that holds the real keys and
 * meters the calls, with no change here. `local` (any OpenAI-compatible server:
 * Ollama, LM Studio, vLLM) has no key, endpoint or variable of its own: it is
 * reached only on the route a client sets with ACP's `providers/set`.
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { createXai } from "@ai-sdk/xai";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import { cloudflareRequestBody } from "./cloudflare-request-body.ts";
import { wrapFetchWithLiveness } from "./fetch-liveness.ts";
import { googleStreamErrorMiddleware } from "./google-stream-error.ts";

/**
 * Where one provider's calls go and the headers they carry, as a client set it
 * with ACP's `providers/set`. The headers are the call's whole authorization:
 * none of the process's keys go with it, and empty headers send none.
 */
export interface ProviderRoute {
  baseUrl: string;
  headers: Record<string, string>;
}

/**
 * A session's own access to its models: what the client set per provider over
 * ACP (`providers/set`, `providers/disable`). A route sends the provider's calls
 * to its base URL with its headers alone; `null` is a provider the client turned
 * off, which refuses every call. A provider the session says nothing about uses
 * the process's key and endpoint.
 */
export interface ModelAccess {
  providers?: Record<string, ProviderRoute | null>;
}

export type ModelResolver = (model: string, access?: ModelAccess) => LanguageModelV4;

type Env = Record<string, string | undefined>;

/** The providers nimblebrain-agent speaks, by the provider half of a model string. */
export const PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "xai",
  "nebius",
  "greenpt",
  "cloudflare",
  "local",
] as const;

type Provider = (typeof PROVIDERS)[number];

/**
 * Each provider's API protocol, in ACP's `providers/*` terms. xAI, Nebius,
 * GreenPT, Cloudflare and a local server speak OpenAI's API (Chat Completions);
 * Gemini's has no well-known name, so it is named.
 */
export const PROVIDER_PROTOCOLS: Record<Provider, string> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "gemini",
  xai: "openai",
  nebius: "openai",
  greenpt: "openai",
  cloudflare: "openai",
  local: "openai",
};

/**
 * Where each provider's calls go when neither the session nor the process says.
 * Cloudflare's endpoint carries the account, so it has no fixed one
 * ({@link cloudflareBaseUrl}); a local server's is wherever the client says.
 */
const DEFAULT_BASE_URLS: Record<Exclude<Provider, "cloudflare" | "local">, string> = {
  anthropic: "https://api.anthropic.com/v1",
  openai: "https://api.openai.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
  xai: "https://api.x.ai/v1",
  nebius: "https://api.tokenfactory.nebius.com/v1",
  greenpt: "https://api.greenpt.ai/v1",
};

/**
 * The variable that names each provider's base URL in the process's environment.
 * `local` has none: its endpoint is the client's to give, over `providers/set`.
 */
const BASE_URL_VARS: Record<Exclude<Provider, "local">, string> = {
  anthropic: "ANTHROPIC_BASE_URL",
  openai: "OPENAI_BASE_URL",
  google: "GOOGLE_GENERATIVE_AI_BASE_URL",
  xai: "XAI_BASE_URL",
  nebius: "NEBIUS_BASE_URL",
  greenpt: "GREENPT_BASE_URL",
  cloudflare: "CLOUDFLARE_BASE_URL",
};

/** Cloudflare Workers AI's OpenAI-compatible endpoint, under the account. */
function cloudflareBaseUrl(accountId: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1`;
}

/**
 * Where a provider's calls go on the process's own configuration. Cloudflare's,
 * with no base URL set, is built from `CLOUDFLARE_ACCOUNT_ID`, and names the
 * variable when that is unset too. `local` has no process route: `null`.
 */
export function processBaseUrl(provider: Provider, env: Env): string | null {
  if (provider === "local") return null;
  const set = env[BASE_URL_VARS[provider]];
  if (set) return set;
  if (provider !== "cloudflare") return DEFAULT_BASE_URLS[provider];
  return cloudflareBaseUrl(env.CLOUDFLARE_ACCOUNT_ID ?? "<CLOUDFLARE_ACCOUNT_ID>");
}

/** GreenPT's OpenAI-compatible endpoint. */
const GREENPT_BASE_URL = "https://api.greenpt.ai/v1";

/** Nebius Token Factory's OpenAI-compatible endpoint. */
const NEBIUS_BASE_URL = "https://api.tokenfactory.nebius.com/v1";

/**
 * The key a provider's client is built with on a client's route. The client
 * needs one; {@link routeFetch} removes it from every request.
 */
const ROUTE_KEY_PLACEHOLDER = "client-route";

/** The headers provider clients carry a key in. */
const KEY_HEADERS = ["x-api-key", "x-goog-api-key", "authorization"];

/**
 * The fetch a provider's calls go through on a route the client set: every
 * header a provider client puts its key in is removed, and the route's headers
 * are set, so the call carries the client's authorization and nothing else.
 */
function routeFetch(route: ProviderRoute, base: typeof fetch = globalThis.fetch): typeof fetch {
  const withRoute = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    for (const name of KEY_HEADERS) headers.delete(name);
    for (const [name, value] of Object.entries(route.headers)) headers.set(name, value);
    return base(input, { ...init, headers });
  };
  return Object.assign(withRoute, { preconnect: base.preconnect }) as typeof fetch;
}

export function createModelResolver(env: Env = process.env): ModelResolver {
  const cache = new Map<string, LanguageModelV4>();
  return (model, access) => {
    // A session's own routes are never cached: they live as long as the session.
    if (access) return resolveModel(model, env, access);
    const cached = cache.get(model);
    if (cached) return cached;
    const resolved = resolveModel(model, env);
    cache.set(model, resolved);
    return resolved;
  };
}

/** How one provider's client is keyed and where it calls. */
interface ClientAccess {
  apiKey: string;
  baseURL?: string;
  fetch?: typeof fetch;
}

/**
 * The route the client set for a provider, if any. A provider the client
 * disabled refuses the call.
 */
function sessionRoute(
  provider: string,
  access: ModelAccess | undefined,
): ProviderRoute | undefined {
  const route = access?.providers?.[provider];
  if (route === null) {
    throw new Error(`Provider "${provider}" is disabled for this session (providers/disable)`);
  }
  return route;
}

/**
 * One provider's key, base URL and fetch: the client's route for the provider
 * when it set one, else the process's key and base URL variable.
 */
function clientAccess(
  env: Env,
  vars: { key: string; baseURL: string },
  provider: string,
  access: ModelAccess | undefined,
): ClientAccess {
  const route = sessionRoute(provider, access);
  if (route) {
    return { apiKey: ROUTE_KEY_PLACEHOLDER, baseURL: route.baseUrl, fetch: routeFetch(route) };
  }
  const baseURL = env[vars.baseURL];
  return { apiKey: required(env, vars.key), ...(baseURL ? { baseURL } : {}) };
}

function resolveModel(model: string, env: Env, access?: ModelAccess): LanguageModelV4 {
  const separator = model.indexOf(":");
  if (separator < 0)
    throw new Error(`Model "${model}" names no provider (expected provider:model)`);
  const provider = model.slice(0, separator);
  const modelId = model.slice(separator + 1);
  const client = (key: string, baseURL: string) =>
    clientAccess(env, { key, baseURL }, provider, access);
  switch (provider) {
    case "anthropic": {
      const { fetch: base, ...keyed } = client("ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL");
      const anthropic = createAnthropic({
        ...keyed,
        // Re-arms the stream watchdog on Anthropic's keep-alive pings (fetch-liveness.ts).
        fetch: wrapFetchWithLiveness(base ?? globalThis.fetch) as typeof fetch,
      });
      // Tool arguments are validated by the API before they stream.
      return wrapLanguageModel({
        model: anthropic.languageModel(modelId),
        middleware: defaultSettingsMiddleware({
          settings: { providerOptions: { anthropic: { toolStreaming: false } } },
        }),
      });
    }
    case "openai":
      return createOpenAI(client("OPENAI_API_KEY", "OPENAI_BASE_URL")).languageModel(modelId);
    // An error Gemini sends inside the stream fails the call (google-stream-error.ts).
    case "google":
      return wrapLanguageModel({
        model: createGoogleGenerativeAI(
          client("GOOGLE_GENERATIVE_AI_API_KEY", "GOOGLE_GENERATIVE_AI_BASE_URL"),
        ).languageModel(modelId),
        middleware: googleStreamErrorMiddleware,
      });
    // Chat Completions, named rather than the adapter's default, which has moved
    // between adapter majors.
    case "xai":
      return createXai(client("XAI_API_KEY", "XAI_BASE_URL")).chat(modelId);
    // OpenAI-compatible APIs, built with the adapter for exactly that. Each asks
    // for streamed usage (without it every call meters at zero) and keeps a
    // response format's schema.
    case "nebius": {
      const { baseURL, ...rest } = client("NEBIUS_API_KEY", "NEBIUS_BASE_URL");
      return createOpenAICompatible({
        name: "nebius",
        ...rest,
        baseURL: baseURL ?? NEBIUS_BASE_URL,
        includeUsage: true,
        supportsStructuredOutputs: true,
      }).languageModel(modelId);
    }
    case "greenpt": {
      const { baseURL, ...rest } = client("GREENPT_API_KEY", "GREENPT_BASE_URL");
      return createOpenAICompatible({
        name: "greenpt",
        ...rest,
        baseURL: baseURL ?? GREENPT_BASE_URL,
        includeUsage: true,
        supportsStructuredOutputs: true,
      }).languageModel(modelId);
    }
    // Workers AI carries the account in its path, so with no route and no base
    // URL the endpoint is built from CLOUDFLARE_ACCOUNT_ID. Its gpt-oss models
    // refuse two message shapes the adapter sends (cloudflare-request-body.ts).
    case "cloudflare": {
      const { baseURL, ...rest } = client("CLOUDFLARE_API_KEY", "CLOUDFLARE_BASE_URL");
      return createOpenAICompatible({
        name: "cloudflare",
        ...rest,
        baseURL: baseURL ?? cloudflareBaseUrl(required(env, "CLOUDFLARE_ACCOUNT_ID")),
        includeUsage: true,
        transformRequestBody: cloudflareRequestBody,
      }).languageModel(modelId);
    }
    // Any OpenAI-compatible server (Ollama, LM Studio, vLLM), on the client's
    // route alone: no process key or endpoint. The model id is whatever the
    // server serves, catalog or not. A route with no headers sends no
    // Authorization at all, since a local server usually takes none.
    case "local": {
      const route = sessionRoute(provider, access);
      if (!route) {
        throw new Error(
          'Provider "local" has no route: the client must set its base URL with ACP\'s providers/set',
        );
      }
      return createOpenAICompatible({
        name: "local",
        baseURL: route.baseUrl,
        fetch: routeFetch(route),
        includeUsage: true,
        supportsStructuredOutputs: true,
      }).languageModel(modelId);
    }
    default:
      throw new Error(`nimblebrain-agent has no provider "${provider}" (${PROVIDERS.join(", ")})`);
  }
}

function required(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}
