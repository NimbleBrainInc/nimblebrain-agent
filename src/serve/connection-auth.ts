/**
 * Who may open a connection to a serving worker: the runtime that runs its
 * pool, proving it with a connection credential on every request.
 *
 * The credential is a compact JWS (`alg: EdDSA`, Ed25519) the runtime signs
 * with its run key. The worker holds no secret to check it with: it reads the
 * runtime's public key set from a URL or a file it is configured with, and
 * verifies the signature against it, the audience (`acp-worker`, which no other
 * credential the runtime mints carries), and the expiry.
 *
 * Only the runtime holds the private half of its key set, so a signature that
 * verifies already says who signed; the audience is what separates a connection
 * credential from the same key's other tokens. The issuer check is optional: it
 * adds defense in depth where one key set might serve several issuers, and a
 * worker that reads a single runtime's key set needs none.
 *
 * A key it does not know, or a key
 * set older than its maximum age, sends it back to the key set, at most once
 * per refresh interval whether the read succeeds or fails: a rotation is picked
 * up, a key removed from the set stops verifying within the maximum age, and a
 * flood of unknown key ids is not a flood of reads. A set it cannot refresh
 * past its maximum age verifies nothing.
 *
 * A file is read again by path on every refresh, so a file replaced in place
 * (a Kubernetes Secret volume swaps its `..data` symlink) rotates the keys with
 * no restart.
 */

import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { readFile } from "node:fs/promises";

/** The audience of a connection credential. */
export const CONNECTION_AUDIENCE = "acp-worker";

/** Clock skew allowed against the runtime's clock. */
const LEEWAY_S = 60;

/** The least time between two fetches of the key set. */
const REFRESH_INTERVAL_MS = 30_000;

/** How long a fetched key set is trusted: the bound on honoring a removed key. */
const MAX_KEY_SET_AGE_MS = 300_000;

export interface ConnectionAuthOptions {
  /** The runtime's public key set (its `/.well-known/run-keys.json`). Exactly one of this and `jwksFile`. */
  jwksUrl?: string;
  /** A file holding that key set, in the same shape. Exactly one of this and `jwksUrl`. */
  jwksFile?: string;
  /**
   * The issuer the runtime names itself as: its public origin. Compared as an
   * origin ({@link issuerOrigin}), so any spelling of the runtime's origin matches.
   * Optional: unset, `iss` is not checked, and the key set and audience alone
   * decide.
   */
  issuer?: string;
  audience?: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

/** Why a request was refused. The reason is logged; the caller sees only a 401. */
export class ConnectionRefused extends Error {}

export interface ConnectionAuth {
  /** Accept the request's `Authorization: Bearer` credential, or throw {@link ConnectionRefused}. */
  check(authorization: string | null): Promise<void>;
  /** The checks this runs, for the startup log: the key set's source (a URL's origin only), the audience, the issuer. */
  readonly summary: string;
}

interface Jwk {
  kty?: string;
  crv?: string;
  x?: string;
  kid?: string;
}

/**
 * The configured issuer as the origin the runtime signs: `new URL(value).origin`,
 * which lowercases the scheme and host, drops a default port and a trailing slash,
 * and writes an international host in punycode, as the runtime does when it
 * derives its own. A value that is not an origin could never match a credential,
 * so it is refused here, when the worker starts: one that does not parse, one
 * with no host (`localhost:8080` parses with an opaque origin), and one with a
 * path, query or fragment, which the runtime refuses as a public origin too.
 */
export function issuerOrigin(value: string, name = "issuer"): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a URL: "${value}"`);
  }
  const hasPath = url.pathname.replace(/\/+$/, "") !== "";
  if (url.origin === "null" || hasPath || url.search || url.hash) {
    throw new Error(`${name} must be an origin (scheme and host only): "${value}"`);
  }
  return url.origin;
}

export function createConnectionAuth(opts: ConnectionAuthOptions): ConnectionAuth {
  const issuer = opts.issuer === undefined ? undefined : issuerOrigin(opts.issuer);
  const audience = opts.audience ?? CONNECTION_AUDIENCE;
  const now = opts.now ?? Date.now;
  const loadKeySet = keySetSource(opts);
  let keys = new Map<string, KeyObject>();
  let fetchedAt = Number.NEGATIVE_INFINITY;
  let attemptedAt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<void> | null = null;

  const refresh = () => {
    inFlight ??= (async () => {
      attemptedAt = now();
      try {
        keys = await loadKeySet();
        fetchedAt = now();
      } catch (err) {
        if (err instanceof ConnectionRefused) throw err;
        throw new ConnectionRefused(
          `key set unreachable: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };

  const fresh = () => now() - fetchedAt < MAX_KEY_SET_AGE_MS;

  const keyFor = async (kid: string): Promise<KeyObject> => {
    const known = keys.get(kid);
    if (known && fresh()) return known;
    // A fetch in flight is joined, so a burst at start waits for the one fetch.
    if (inFlight || now() - attemptedAt >= REFRESH_INTERVAL_MS) await refresh();
    const fetched = keys.get(kid);
    if (!fetched) throw new ConnectionRefused("unknown key id");
    if (!fresh()) throw new ConnectionRefused("key set stale");
    return fetched;
  };

  const keySet = opts.jwksUrl
    ? `key set at ${urlOrigin(opts.jwksUrl)}`
    : `key set file ${opts.jwksFile}`;
  return {
    summary: `${keySet}, audience ${audience}, issuer ${issuer ?? "not checked"}`,
    async check(authorization) {
      const jws = parseJws(authorization);
      const key = await keyFor(jws.kid);
      if (!verify(null, jws.signed, key, jws.signature)) {
        throw new ConnectionRefused("bad signature");
      }
      checkClaims(jws.claims, { issuer, audience, nowS: now() / 1000 });
    },
  };
}

/**
 * A key-set URL for the log: its origin only, since its userinfo, path or query
 * may carry a credential, and a credential is never logged.
 */
function urlOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "an unparseable URL";
  }
}

/** Where the key set is read from: the one of `jwksUrl` and `jwksFile` that is set. */
function keySetSource(opts: ConnectionAuthOptions): () => Promise<Map<string, KeyObject>> {
  const { jwksUrl, jwksFile } = opts;
  if (!jwksUrl === !jwksFile) throw new Error("name exactly one of jwksUrl and jwksFile");
  if (jwksFile) return async () => keySetFrom(JSON.parse(await readFile(jwksFile, "utf8")));
  const fetchFn = opts.fetch ?? globalThis.fetch;
  return async () => {
    const res = await fetchFn(jwksUrl!);
    if (!res.ok) throw new ConnectionRefused(`key set answered ${res.status}`);
    return keySetFrom((await res.json()) as { keys?: Jwk[] });
  };
}

/** The runtime's Ed25519 keys by key id; other keys in the set are skipped. */
function keySetFrom(body: { keys?: Jwk[] }): Map<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  for (const jwk of body.keys ?? []) {
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.kid || !jwk.x) continue;
    keys.set(
      jwk.kid,
      createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" }),
    );
  }
  return keys;
}

interface Jws {
  kid: string;
  signed: Buffer;
  signature: Buffer;
  claims: Claims;
}

interface Claims {
  iss?: unknown;
  aud?: unknown;
  exp?: unknown;
  iat?: unknown;
}

/** A bearer credential as an EdDSA compact JWS, or a refusal. */
function parseJws(authorization: string | null): Jws {
  if (!authorization?.startsWith("Bearer ")) throw new ConnectionRefused("no bearer credential");
  const [headerPart, claimsPart, signaturePart, ...rest] = authorization
    .slice("Bearer ".length)
    .split(".");
  if (!headerPart || !claimsPart || !signaturePart || rest.length > 0) {
    throw new ConnectionRefused("not a compact JWS");
  }
  const header = decode(headerPart) as { alg?: unknown; kid?: unknown };
  if (header.alg !== "EdDSA" || typeof header.kid !== "string") {
    throw new ConnectionRefused("not an EdDSA credential with a key id");
  }
  return {
    kid: header.kid,
    signed: Buffer.from(`${headerPart}.${claimsPart}`, "ascii"),
    signature: Buffer.from(signaturePart, "base64url"),
    claims: decode(claimsPart) as Claims,
  };
}

/** The claims of a verified credential: this audience, in date, and this issuer when one is set. */
function checkClaims(
  claims: Claims,
  expect: { issuer: string | undefined; audience: string; nowS: number },
): void {
  if (expect.issuer !== undefined && claims.iss !== expect.issuer) {
    throw new ConnectionRefused("wrong issuer");
  }
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(expect.audience)) throw new ConnectionRefused("wrong audience");
  if (typeof claims.exp !== "number" || claims.exp + LEEWAY_S <= expect.nowS) {
    throw new ConnectionRefused("expired");
  }
  if (typeof claims.iat === "number" && claims.iat - LEEWAY_S > expect.nowS) {
    throw new ConnectionRefused("issued in the future");
  }
}

function decode(part: string): unknown {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    throw new ConnectionRefused("unreadable credential");
  }
}
