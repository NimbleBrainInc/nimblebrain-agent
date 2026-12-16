/**
 * The sessions a worker holds, against its cap (`NB_AGENT_MAX_SESSIONS`).
 *
 * A place is held from the moment the worker admits a new connection, so
 * connections that arrive together cannot all pass the cap before any of them
 * opens its session. The connection's first session takes that place; it is
 * given back when the session closes, or when the connection closes, whichever
 * comes first. With no cap every request gets a place, so the count is still
 * reported.
 */

import type { SessionPlace } from "../acp/agent.ts";

export interface SessionCapacity {
  /** The cap; `undefined` means none. */
  readonly max: number | undefined;
  /** The places held now. */
  held(): number;
  /** Whether a new connection would be refused. */
  full(): boolean;
  /** A place, or `null` at the cap. */
  take(): SessionPlace | null;
}

export function createSessionCapacity(max?: number): SessionCapacity {
  let held = 0;
  const full = () => max !== undefined && held >= max;
  return {
    max,
    held: () => held,
    full,
    take() {
      if (full()) return null;
      held++;
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          held--;
        },
      };
    },
  };
}
