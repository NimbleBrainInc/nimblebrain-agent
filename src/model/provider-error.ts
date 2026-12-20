/**
 * Reading a model call's failure, whichever SDK threw it.
 *
 * The engine calls `model.doStream()`, so a provider failure arrives as the AI
 * SDK's `APICallError`, which carries the HTTP status in `statusCode` and the
 * response body in `responseBody`. Other errors (a vendor SDK, a test double)
 * carry the status in `status`. Both are read here so every classifier sees the
 * same number.
 */

/** The failure's HTTP status: a vendor SDK's `status`, else the AI SDK's `statusCode`. */
export function providerStatus(err: unknown): number | undefined {
  if (err === null || typeof err !== "object") return undefined;
  const { status, statusCode } = err as { status?: unknown; statusCode?: unknown };
  if (typeof status === "number") return status;
  if (typeof statusCode === "number") return statusCode;
  return undefined;
}

/** The body of a model gateway's answer to a call past the run's model budget. */
const BUDGET_REFUSAL_BODY = "rate limit exceeded";

const TOO_MANY_REQUESTS = 429;

/**
 * Whether `err` is a model gateway's refusal of a call because the run's model
 * budget is spent: 429 with the body `rate limit exceeded` (`text/plain`). No
 * provider answers in that form (a provider's 429 is its own JSON error, which
 * a gateway passes through), and a retry cannot clear it, since the budget does
 * not refill within a run. The AI SDK marks it `isRetryable` like any other
 * 429, so the retry policy reads this first.
 *
 * The agent does not end the run on it: the turn fails with the call's status
 * and body (`src/acp/model-error.ts`), and the host, which knows whether its
 * endpoint is a gateway, decides what the refusal means.
 */
export function isGatewayBudgetRefusal(err: unknown): boolean {
  if (providerStatus(err) !== TOO_MANY_REQUESTS) return false;
  const { responseBody } = err as { responseBody?: unknown };
  return typeof responseBody === "string" && responseBody.trim() === BUDGET_REFUSAL_BODY;
}

const UNAUTHORIZED = 401;
const BAD_REQUEST = 400;

/**
 * The 400 text by which a provider refuses a key: Gemini's `ErrorInfo` reason
 * `API_KEY_INVALID` (its message `API key not valid`), and xAI's
 * `Incorrect API key provided`. No other 400 a provider answers says either.
 */
const KEY_REFUSAL_400 = /API_KEY_INVALID|API key not valid|Incorrect API key/;

/**
 * Whether the endpoint refused the call for its key, in any provider's form:
 * 401 (Anthropic, OpenAI, Nebius, GreenPT, Cloudflare, an OpenAI-compatible
 * server), or a 400 whose body or message is Gemini's or xAI's key refusal.
 * Read from the error's shape alone, so a host is told one thing for every
 * provider (`kind: "auth"`, `src/acp/model-error.ts`) and needs none of their
 * error formats.
 */
export function isKeyRefusal(err: unknown): boolean {
  const status = providerStatus(err);
  if (status === UNAUTHORIZED) return true;
  if (status !== BAD_REQUEST) return false;
  const { responseBody, message } = err as { responseBody?: unknown; message?: unknown };
  return [responseBody, message].some(
    (text) => typeof text === "string" && KEY_REFUSAL_400.test(text),
  );
}
