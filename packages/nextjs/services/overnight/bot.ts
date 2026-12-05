import { type ExplainCollateral, decidePolicy } from "./policy";
import type { Decision, PolicyInput } from "./types";

// Both comparisons use the verified terms and keep the original evidence.
export function decideBot(input: PolicyInput, explain?: ExplainCollateral): Decision {
  return decidePolicy(input, explain, "bot");
}

export function decideFloorRule(input: PolicyInput, explain?: ExplainCollateral): Decision {
  return decidePolicy(input, explain, "floor");
}
