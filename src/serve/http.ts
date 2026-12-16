/**
 * nimblebrain-agent as a long-lived worker: ACP over Streamable HTTP, many
 * connections and sessions in one process.
 *
 * Routes:
 *   POST/GET/DELETE /acp   the ACP transport, behind the connection check
 *   GET /healthz           the process is up (a liveness probe)
 *   GET /readyz            the process takes new sessions (a readiness probe; 503 while
 *                          draining), with the sessions it holds and its cap
 *
 * Each accepted connection gets an agent of its own, so a connection that
 * closes ends only its own sessions. Draining stops new connections and new
 * sessions, waits for the turns in flight up to a limit, then closes.
 *
 * With a session cap (`maxSessions`), a new connection is admitted only while
 * the worker holds fewer sessions than the cap. One past it is refused before
 * anything starts, 503 with `Retry-After` and the body `at capacity` (a
 * draining worker answers `draining`, with no `Retry-After`), and the response
 * closes its socket, so the client's retry opens a new one, which a Service
 * may send to another worker. Requests on an open connection are never
 * refused for capacity. `/readyz` stays 200 at the cap and only reports it: a
 * worker taken out of a Service would strand its open connections, whose
 * later requests can reach another worker.
 *
 * Served by `node:http` through the SDK's Node adapter: a session's SSE stream
 * must deliver its first event at once, and `Bun.serve` with the Web-standard
 * handler holds it back, so the client never sends the turn's prompt.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createNodeHttpHandler } from "@agentclientprotocol/sdk/experimental/node";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import {
  type AgentLifecycle,
  type AgentOptions,
  createAgent,
  type SessionPlace,
} from "../acp/agent.ts";
import { log } from "../observability/log.ts";
import { createSessionCapacity } from "./capacity.ts";
import { type ConnectionAuth, ConnectionRefused } from "./connection-auth.ts";

export const ACP_PATH = "/acp";

/**
 * How long a drain keeps connections open after the last turn ends. A turn
 * ends in the agent before its last messages (the prompt's response, the final
 * updates) are written to the client, so closing at once could drop them.
 */
const FLUSH_GRACE_MS = 1_000;

/** The header the ACP transport names an open connection by. */
const CONNECTION_ID_HEADER = "acp-connection-id";

/** Seconds a client refused at the cap is told to wait before it tries again. */
export const AT_CAPACITY_RETRY_AFTER_S = 1;

/** The body of a refusal at the cap, which tells it apart from a draining worker's (`draining`). */
export const AT_CAPACITY_BODY = "at capacity";

export interface ServeOptions {
  hostname: string;
  port: number;
  /** Who may connect; `null` only on loopback, for a developer's own machine. */
  auth: ConnectionAuth | null;
  /** The longest a drain waits for the turns in flight. */
  drainMs: number;
  /** The most sessions the worker holds at once; `undefined` means no cap. */
  maxSessions?: number;
}

/** What `/readyz` answers. */
export interface Readiness {
  status: "ready" | "draining" | "at_capacity";
  /** The sessions held, counting a new connection's place until its session opens. */
  sessions: number;
  /** The cap, or `null` for none. */
  maxSessions: number | null;
}

export interface Worker {
  /** Where the ACP transport is served. */
  url: string;
  /** Refuse new connections and sessions, wait for the turns in flight, then close. */
  drain(): Promise<void>;
  /** Close at once. */
  stop(): Promise<void>;
}

export async function serveHttp(
  agent: Omit<AgentOptions, "lifecycle">,
  opts: ServeOptions,
): Promise<Worker> {
  if (!opts.auth && !isLoopback(opts.hostname)) {
    throw new Error(
      `refusing to serve on ${opts.hostname} without a connection check: only loopback may run without one`,
    );
  }
  let draining = false;
  let turns = 0;
  let turnsDone: (() => void) | null = null;
  const capacity = createSessionCapacity(opts.maxSessions);
  const lifecycle: AgentLifecycle = {
    openSession(reserved) {
      if (draining) {
        reserved?.release();
        return "draining";
      }
      return reserved ?? capacity.take() ?? "at_capacity";
    },
    turnStarted: () => {
      turns++;
    },
    turnEnded: () => {
      turns--;
      if (turns === 0) turnsDone?.();
    },
  };
  // The place a new connection's request took, handed to the agent the request creates.
  const reservations = new AsyncLocalStorage<Reservation>();
  const acpServer = new AcpServer({
    createAgent: () => {
      const reservation = reservations.getStore();
      if (reservation) reservation.claimed = true;
      return createAgent({
        ...agent,
        lifecycle,
        ...(reservation ? { reserved: reservation.place } : {}),
      });
    },
  });

  const acpHandler = createNodeHttpHandler(acpServer);

  const respond = (res: ServerResponse, status: number, body?: string) => {
    res.writeHead(status, body ? { "content-type": "text/plain" } : {});
    res.end(body);
  };
  const readiness = (): Readiness => ({
    status: draining ? "draining" : capacity.full() ? "at_capacity" : "ready",
    sessions: capacity.held(),
    maxSessions: capacity.max ?? null,
  });
  /** Whether the request's credential passes the connection check; answers it when not. */
  const authorized = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if (opts.auth) {
      try {
        await opts.auth.check(req.headers.authorization ?? null);
      } catch (err) {
        if (!(err instanceof ConnectionRefused)) throw err;
        log.warn(`[serve] connection refused: ${err.message}`);
        respond(res, 401);
        return false;
      }
    }
    return true;
  };
  /**
   * A new connection: refused while draining or at the cap, else admitted
   * holding a place, which the agent its `initialize` creates takes over. A
   * place no agent took, or whose `initialize` failed, is given back when the
   * response ends.
   */
  const admitNew = (req: IncomingMessage, res: ServerResponse) => {
    if (draining) return respond(res, 503, "draining");
    const place = capacity.take();
    if (!place) {
      log.info("[serve] new connection refused: at capacity", {
        sessions: capacity.held(),
        max_sessions: capacity.max,
      });
      res.writeHead(503, {
        "content-type": "text/plain",
        "retry-after": String(AT_CAPACITY_RETRY_AFTER_S),
        connection: "close",
      });
      res.end(AT_CAPACITY_BODY);
      return;
    }
    const reservation: Reservation = { place, claimed: false };
    res.once("close", () => {
      if (!reservation.claimed || res.statusCode !== 200) place.release();
    });
    reservations.run(reservation, () => acpHandler(req, res));
  };

  const route = async (req: IncomingMessage, res: ServerResponse) => {
    const pathname = new URL(req.url ?? "/", "http://worker").pathname;
    if (pathname === "/healthz") return respond(res, 200, "ok");
    if (pathname === "/readyz") {
      const ready = readiness();
      res.writeHead(ready.status === "draining" ? 503 : 200, {
        "content-type": "application/json",
      });
      res.end(JSON.stringify(ready));
      return;
    }
    if (pathname !== ACP_PATH) return respond(res, 404);
    if (!(await authorized(req, res))) return;
    if (req.headers[CONNECTION_ID_HEADER] === undefined) admitNew(req, res);
    else acpHandler(req, res);
  };

  const http = createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      log.error(`[serve] request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) respond(res, 500);
      else res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(opts.port, opts.hostname, () => resolve());
  });
  const address = http.address();
  const port = typeof address === "object" && address ? address.port : opts.port;

  const stop = async () => {
    await acpServer.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  };

  return {
    url: `http://${opts.hostname.includes(":") ? `[${opts.hostname}]` : opts.hostname}:${port}${ACP_PATH}`,
    async drain() {
      draining = true;
      const inFlight = turns > 0;
      if (inFlight) {
        await Promise.race([
          new Promise<void>((resolve) => {
            turnsDone = resolve;
          }),
          Bun.sleep(opts.drainMs),
        ]);
      }
      if (turns > 0) log.warn(`[serve] drain limit reached with ${turns} turn(s) in flight`);
      else if (inFlight) await Bun.sleep(FLUSH_GRACE_MS);
      await stop();
    },
    stop,
  };
}

/** A new connection's place, and whether the agent its request created took it. */
interface Reservation {
  place: SessionPlace;
  claimed: boolean;
}

function isLoopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "::1" || hostname === "localhost";
}
