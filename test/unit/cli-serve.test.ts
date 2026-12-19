import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionAuthFrom, maxSessionsFrom } from "../../src/cli.ts";

describe("serve's connection check, from the environment", () => {
  test("needs the runtime's key set", () => {
    expect(() => connectionAuthFrom({})).toThrow(
      /serve needs NB_AGENT_AUTH_JWKS_URL or NB_AGENT_AUTH_JWKS_FILE/,
    );
    expect(() => connectionAuthFrom({ NB_AGENT_AUTH_ISSUER: "https://r" })).toThrow(
      /serve needs NB_AGENT_AUTH_JWKS_URL or NB_AGENT_AUTH_JWKS_FILE/,
    );
    expect(
      connectionAuthFrom({
        NB_AGENT_AUTH_JWKS_URL: "http://r/.well-known/run-keys.json",
        NB_AGENT_AUTH_ISSUER: "https://r/",
      })?.summary,
    ).toBe("key set http://r/.well-known/run-keys.json, audience acp-worker, issuer https://r");
  });

  test("checks no issuer when none is set", () => {
    for (const issuer of [undefined, ""]) {
      expect(
        connectionAuthFrom({
          NB_AGENT_AUTH_JWKS_URL: "http://r/.well-known/run-keys.json",
          NB_AGENT_AUTH_ISSUER: issuer,
        })?.summary,
      ).toBe("key set http://r/.well-known/run-keys.json, audience acp-worker, issuer not checked");
    }
  });

  test("takes the key set from a file instead of a URL, but not from both", () => {
    const dir = mkdtempSync(join(tmpdir(), "nb-agent-keys-"));
    const file = join(dir, "run-keys.json");
    writeFileSync(file, JSON.stringify({ keys: [] }));
    try {
      expect(
        connectionAuthFrom({ NB_AGENT_AUTH_JWKS_FILE: file, NB_AGENT_AUTH_ISSUER: "https://r" }),
      ).not.toBeNull();
      expect(() =>
        connectionAuthFrom({
          NB_AGENT_AUTH_JWKS_FILE: file,
          NB_AGENT_AUTH_JWKS_URL: "http://r/.well-known/run-keys.json",
          NB_AGENT_AUTH_ISSUER: "https://r",
        }),
      ).toThrow(/not both/);
      expect(connectionAuthFrom({ NB_AGENT_AUTH_JWKS_FILE: file })).not.toBeNull();
      expect(() =>
        connectionAuthFrom({
          NB_AGENT_AUTH_JWKS_FILE: join(dir, "missing.json"),
          NB_AGENT_AUTH_ISSUER: "https://r",
        }),
      ).toThrow(/does not exist/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test("refuses an issuer that is not an origin, naming the variable", () => {
    expect(() =>
      connectionAuthFrom({
        NB_AGENT_AUTH_JWKS_URL: "http://r/.well-known/run-keys.json",
        NB_AGENT_AUTH_ISSUER: "https://r/v1/auth",
      }),
    ).toThrow(/NB_AGENT_AUTH_ISSUER must be an origin/);
  });

  test("runs without one only when told to", () => {
    expect(connectionAuthFrom({ NB_AGENT_AUTH: "none" })).toBeNull();
  });
});

describe("serve's session cap, from the environment", () => {
  test("is none when unset or empty, so an install that sets nothing is unchanged", () => {
    expect(maxSessionsFrom({})).toEqual({});
    expect(maxSessionsFrom({ NB_AGENT_MAX_SESSIONS: "" })).toEqual({});
  });

  test("takes a positive integer and refuses anything else", () => {
    expect(maxSessionsFrom({ NB_AGENT_MAX_SESSIONS: "12" })).toEqual({ maxSessions: 12 });
    for (const bad of ["0", "-3", "1.5", "many"]) {
      expect(() => maxSessionsFrom({ NB_AGENT_MAX_SESSIONS: bad })).toThrow(
        /NB_AGENT_MAX_SESSIONS must be a positive integer/,
      );
    }
  });
});
