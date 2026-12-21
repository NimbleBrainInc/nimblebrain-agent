/**
 * A token budget as a spend gate: the input and output tokens every model call
 * it is debited with may spend, summed. A host whose gateway holds a session to
 * a budget sends it (the session option `tokenBudget`), so the engine clamps the
 * last call's output to what is left, reminds the model on the call before the
 * one the budget could not pay for, and stops before passing it, instead of the
 * gateway refusing the call mid-task.
 *
 * Calls run one at a time, so a check reserves nothing: what a call may spend
 * is what the budget has left when it is checked. A refusal names no account;
 * the budget is the host's, and the host names what bound it.
 */

import type { TokenUsage } from "../usage/types.ts";
import type { SpendGate } from "./types.ts";

export function tokenBudgetGate(budget: number): SpendGate {
  let spent = 0;
  const available = () => Math.max(0, budget - spent);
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
