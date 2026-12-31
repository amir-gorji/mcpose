import { settleOverdue } from '../engine/recovery.js';
import { randomId } from '../ids.js';
import type { Ledger } from '../ledger/store.js';
import { assertActive } from '../policy/activate.js';
import { entryOf, type Policy, SAME_USER_OPT_IN } from '../policy/schema.js';

/** Who answers, and how they were recognised. The caller vouches for it. */
export type Approver =
  /** Someone who presented the token of this approver of the policy. */
  | { readonly channel: 'separate-principal'; readonly id: string }
  /** The operating-system user of a process that can write the ledger. */
  | { readonly channel: 'same-user'; readonly user: string };

export interface Answer {
  readonly holdId: string;
  readonly decision: 'approve' | 'deny';
  readonly approver: Approver;
}

/**
 * Records the answer to a pending hold. It sends nothing: an approval is used
 * by the next identical call, which checks every gate again.
 *
 * Every way to answer goes through here, so what an approver may do is decided
 * in one place. The caller has checked the token already.
 *
 * @throws PolicyError when `policy` is not the active one: another one could
 * name other approvers.
 */
export function answerHold(
  ledger: Ledger,
  policy: Policy,
  { holdId, decision, approver }: Answer,
  now: () => number = Date.now,
): { readonly recorded: true } | { readonly refused: string } {
  return ledger.transaction((tx) => {
    assertActive(policy, tx);
    // A hold that expired by now is ended here, and nobody can answer it.
    settleOverdue(tx, now(), randomId('w'));
    const hold = tx.get(
      `SELECT h.action_id, h.state, a.mode, a.effect, a.tool, a.sub
         FROM holds h JOIN actions a ON a.action_id = h.action_id
        WHERE h.hold_id = ?`,
      holdId,
    );
    if (hold === undefined) return { refused: 'there is no such hold' };
    if (hold['state'] !== 'pending') {
      return { refused: `this hold is ${hold['state'] as string} already` };
    }
    const refused = objection(policy, decision, approver, {
      tool: hold['tool'] as string,
      effect: hold['effect'] as 'read' | 'change',
      sub: hold['sub'] as string,
    });
    if (refused !== undefined) return { refused };

    const actionId = hold['action_id'] as string;
    const by =
      approver.channel === 'same-user' ? `os:${approver.user}` : approver.id;
    const decidedAt = now();
    tx.append({
      kind: 'approval',
      mode: hold['mode'] as Policy['mode'],
      holdId,
      actionId,
      decision,
      approver: by,
      channel: approver.channel,
    });
    tx.run(
      `UPDATE holds SET state = ?, approver = ?, channel = ?, decided_at = ?
        WHERE hold_id = ?`,
      decision === 'approve' ? 'approved' : 'declined',
      by,
      approver.channel,
      decidedAt,
      holdId,
    );
    if (decision === 'deny') {
      tx.run(
        "UPDATE actions SET state = 'declined', settled_at = ? WHERE action_id = ?",
        decidedAt,
        actionId,
      );
    }
    return { recorded: true };
  });
}

/** Why this approver may not give this answer. */
function objection(
  policy: Policy,
  decision: Answer['decision'],
  approver: Approver,
  call: { tool: string; effect: 'read' | 'change'; sub: string },
): string | undefined {
  const allowed = entryOf(policy.tools, call.tool)?.approvers;
  if (approver.channel === 'same-user') {
    // Whoever can write the ledger may always say no.
    if (decision === 'deny') return undefined;
    if (
      call.effect === 'change' &&
      policy.approval?.sameUser !== SAME_USER_OPT_IN
    ) {
      return 'the policy does not accept an approval by the same operating-system user';
    }
    return allowed === undefined
      ? undefined
      : 'the rule for this tool names its approvers, and the operating-system user is none of them';
  }
  const { id } = approver;
  if (entryOf(policy.approvers, id) === undefined || id === call.sub) {
    return 'the policy has no such approver';
  }
  return allowed === undefined || allowed.includes(id)
    ? undefined
    : 'this approver may not answer for this tool';
}
