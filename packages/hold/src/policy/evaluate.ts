import { type Decision, defaultsOf, entryOf, type Policy } from './schema.js';

/** A decision and the rule that made it. */
export interface Ruling {
  readonly decision: Decision;
  readonly ruleId: string;
}

/**
 * What the policy file says about a call: the rule for its tool, or the
 * default for a tool that it does not name. It looks at nothing else, so
 * nothing that a client or an upstream says can change the result.
 */
export function evaluate(
  policy: Policy,
  proposal: { readonly tool: string },
): Ruling {
  const rule = entryOf(policy.tools, proposal.tool);
  return rule === undefined
    ? {
        decision: defaultsOf(policy).undeclared,
        ruleId: 'defaults.undeclared',
      }
    : { decision: rule.decision, ruleId: `tools.${proposal.tool}` };
}

const STRICTNESS = { allow: 0, ask: 1, deny: 2 } as const;

/**
 * The more restrictive of two rulings, and the first when they are equal.
 * Every merge of decisions goes through here, so no source can relax another.
 */
export function combine(a: Ruling, b: Ruling): Ruling {
  return STRICTNESS[b.decision] > STRICTNESS[a.decision] ? b : a;
}
