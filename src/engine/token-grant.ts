/**
 * A grant of tokens as a spend gate: the input and output tokens every model
 * call it is debited with may spend, summed. A host whose gateway holds a run
 * to a grant sends it (the session option `runTokenGrant`), so the engine
 * clamps the last call's output to what is left, reminds the model on the call
 * before the one the grant could not pay for, and stops before passing it,
 * instead of the gateway refusing the call mid-task.
 *
 * Calls run one at a time, so a check reserves nothing: what a call may spend
 * is what the grant has left when it is checked. A refusal names no account;
 * the grant is the host's, and the host names what bound it.
 */

import type { TokenUsage } from "../usage/types.ts";
import type { SpendGate } from "./types.ts";

export function tokenGrantGate(grant: number): SpendGate {
  let spent = 0;
  const available = () => Math.max(0, grant - spent);
  return {
    check({ inputTokens, maxOutputTokens, minOutputTokens }) {
      const left = available() - inputTokens;
      if (left < minOutputTokens) return { refused: true };
      return { maxOutputTokens: Math.min(maxOutputTokens, left) };
    },
    debit(actual: TokenUsage) {
      spent += actual.inputTokens + actual.outputTokens;
    },
    available,
  };
}
