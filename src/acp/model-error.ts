/**
 * A request that failed, as the ACP error its client reads.
 *
 * A turn that failed on a model call carries what the provider answered, so a
 * client can tell a refusal it understands (a spent budget, a provider's rate
 * limit, a refused key) from a crash: the call's HTTP status, the provider's own
 * words and, when the provider refused the call's key, `kind: "auth"`, and
 * the turn's usage until then, since the calls before the failed one were made
 * and billed. Any other failure carries its own message, so the client can say
 * why it failed. Either text can echo a credential, so every credential the
 * agent holds is cut from it before it leaves.
 */

import * as acp from "@agentclientprotocol/sdk/unstable";
import type { ModelCallFailure } from "../contract/schema.ts";
import { isKeyRefusal } from "../model/provider-error.ts";
import type { ModelAccess } from "../model/resolve.ts";
import { MODEL_ERROR_KEY, type TurnUsage, USAGE_META_KEY } from "./session-options.ts";

/** The most of the provider's text, or of a failure's message, the error carries. */
const MAX_REASON_CHARS = 500;

/** Environment variables whose values are the agent's model keys: cut at any length. */
const API_KEY_VAR = /_API_KEY$/i;

/** Environment variables whose names suggest a credential. */
const SECRET_VAR = /KEY|TOKEN|SECRET|PASSWORD/i;

/**
 * The shortest value cut for a name that only suggests a credential: such a
 * name also matches settings (`TOKENIZERS_PARALLELISM=false`), and cutting
 * their short values would mangle the text.
 */
const MIN_GUESSED_SECRET_CHARS = 8;

/** The failure's `kind` when the provider refused the call's key, whichever form it refused in. */
export const KEY_REFUSAL_KIND = "auth";

/** What a failed model call reported: its HTTP status, the provider's reason, and its kind. */
export type { ModelCallFailure };

/**
 * The ACP error for a request that failed: an ACP error as it is, a model call's
 * failure as {@link modelCallError} has it, and anything else as JSON-RPC's
 * internal error whose message carries the error's own, with every credential
 * cut. A turn passes its usage, which a turn's failure carries in `data` under
 * {@link USAGE_META_KEY}. Never the SDK's own answer to a thrown error, which
 * says only `Internal error` and sends the uncut message in `data`.
 */
export function agentError(
  err: unknown,
  credentials: readonly string[],
  usage?: TurnUsage,
): acp.RequestError {
  if (err instanceof acp.RequestError) return err;
  if (usage) {
    const failed = modelCallError(err, usage, credentials);
    if (failed) return failed;
  }
  const { message } = (err ?? {}) as { message?: unknown };
  const reason = cut(typeof message === "string" ? message : String(err), credentials);
  return acp.RequestError.internalError(usage ? { [USAGE_META_KEY]: usage } : undefined, reason);
}

/**
 * The ACP error for a turn that failed on a model call, or `undefined` when the
 * error is not one (it carries no HTTP status). Its code stays JSON-RPC's
 * internal error, so a client that reads only the code sees what it saw before.
 */
export function modelCallError(
  err: unknown,
  usage: TurnUsage,
  credentials: readonly string[],
): acp.RequestError | undefined {
  const status = statusOf(err);
  if (status === undefined) return undefined;
  const reason = reasonOf(err, credentials);
  const failure: ModelCallFailure = {
    status,
    ...(reason ? { reason } : {}),
    ...(isKeyRefusal(err) ? { kind: KEY_REFUSAL_KIND } : {}),
  };
  return acp.RequestError.internalError(
    { [MODEL_ERROR_KEY]: failure, [USAGE_META_KEY]: usage },
    `model call failed with status ${status}${reason ? `: ${reason}` : ""}`,
  );
}

/**
 * Every credential the agent holds for a session: the headers of the client's
 * provider routes and of its HTTP MCP servers (a bearer's token on its own too)
 * and the process's model keys, at any length, and the long values in an MCP
 * server's query string and of other variables named like a credential.
 */
export function credentialsOf(
  access: ModelAccess | undefined,
  env: Record<string, string | undefined>,
  mcpServers: readonly acp.McpServer[] = [],
): string[] {
  const routeHeaders = Object.values(access?.providers ?? {}).flatMap((route) =>
    Object.values(route?.headers ?? {}),
  );
  const values = [...routeHeaders, ...mcpServers.flatMap(httpHeadersOf)].flatMap((value) => [
    value,
    value.replace(/^Bearer\s+/i, ""),
  ]);
  values.push(...mcpServers.flatMap(queryValuesOf));
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    if (API_KEY_VAR.test(name)) values.push(value);
    else if (SECRET_VAR.test(name) && value.length >= MIN_GUESSED_SECRET_CHARS) values.push(value);
  }
  return [...new Set(values)].filter((v) => v.trim() !== "");
}

/** An HTTP MCP server's header values. */
function httpHeadersOf(server: acp.McpServer): string[] {
  return "type" in server && server.type === "http" ? server.headers.map((h) => h.value) : [];
}

/**
 * An HTTP MCP server's query values of a credential's length, decoded and as
 * the URL encodes them, since an error can echo either: `?format=json` is a setting.
 */
function queryValuesOf(server: acp.McpServer): string[] {
  if (!("type" in server) || server.type !== "http") return [];
  const url = URL.parse(server.url);
  if (!url) return [];
  const encoded = url.search
    .slice(1)
    .split("&")
    .map((pair) => pair.slice(pair.indexOf("=") + 1));
  return [...url.searchParams.values(), ...encoded].filter(
    (v) => v.length >= MIN_GUESSED_SECRET_CHARS,
  );
}

/** The call's HTTP status: the AI SDK's `statusCode`, or a vendor SDK's `status`. */
function statusOf(err: unknown): number | undefined {
  const { status, statusCode } = (err ?? {}) as { status?: unknown; statusCode?: unknown };
  const code = typeof status === "number" ? status : statusCode;
  return typeof code === "number" && Number.isInteger(code) && code >= 100 && code <= 599
    ? code
    : undefined;
}

/**
 * The provider's reason: the body it answered with (its own words, which the
 * AI SDK's message replaces with the status text when the body is not JSON),
 * else the error's message, with every credential cut and the length capped.
 */
function reasonOf(err: unknown, credentials: readonly string[]): string | undefined {
  const { responseBody, message } = (err ?? {}) as { responseBody?: unknown; message?: unknown };
  const raw =
    typeof responseBody === "string" && responseBody.trim() !== ""
      ? responseBody
      : typeof message === "string"
        ? message
        : "";
  return cut(raw, credentials);
}

/** The text with every credential cut and the length capped, or `undefined` when it is empty. */
function cut(raw: string, credentials: readonly string[]): string | undefined {
  let text = raw.trim();
  // Longest first, so a token is never left half-cut by its own prefix.
  for (const secret of [...credentials].sort((a, b) => b.length - a.length)) {
    text = text.split(secret).join("[redacted]");
  }
  if (text.length > MAX_REASON_CHARS) text = `${text.slice(0, MAX_REASON_CHARS)}…`;
  return text || undefined;
}
