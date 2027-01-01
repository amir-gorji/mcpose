import { hexEqual } from '../digest.js';
import { settleOverdue } from '../engine/recovery.js';
import { randomId } from '../ids.js';
import type { Ledger, LedgerTransaction } from '../ledger/store.js';
import { assertActive } from '../policy/activate.js';
import { entryOf, type Policy, SAME_USER_OPT_IN } from '../policy/schema.js';

/** Who answers, and how they were recognised. The caller vouches for it. */
export type Approver =
  /** Someone who presented the token of this approver of the policy. */
  | { readonly channel: 'separate-principal'; readonly id: string }
  /** The operating-system user of a process that can write the ledger. */
  | { readonly channel: 'same-user'; readonly user: string };

export type Answer = {
  readonly holdId: string;
  readonly approver: Approver;
} & (
  | {
      readonly decision: 'approve';
      /** The digest of the call that the approver was shown. */
      readonly authorizationDigest: string;
    }
  | {
      readonly decision: 'deny';
      /** Not needed for a no, and checked when it is there. */
      readonly authorizationDigest?: string | undefined;
    }
);

type Answered = { readonly recorded: true } | { readonly refused: string };

/** The refusal that the policy can lift, so a command can explain it. */
export const SAME_USER_REFUSED =
  'the policy does not accept an approval by the same operating-system user';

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
  answer: Answer,
  now: () => number = Date.now,
): Answered {
  return answering(ledger, policy, now, (tx) =>
    recordAnswer(tx, policy, answer, now),
  );
}

/**
 * Says no to every pending hold, or to those of one identity, in one
 * transaction. Returns the ids of the holds.
 *
 * @throws PolicyError when `policy` is not the active one.
 */
export function denyAllHolds(
  ledger: Ledger,
  policy: Policy,
  { approver, identity }: { approver: Approver; identity?: string | undefined },
  now: () => number = Date.now,
): string[] {
  return answering(ledger, policy, now, (tx) =>
    tx
      .all(
        `SELECT h.hold_id FROM holds h JOIN actions a ON a.action_id = h.action_id
          WHERE h.state = 'pending' AND a.sub = coalesce(?, a.sub)
          ORDER BY h.opened_at, h.hold_id`,
        identity ?? null,
      )
      .map((row) => row['hold_id'] as string)
      .filter((holdId) => {
        const answer = { holdId, decision: 'deny', approver } as const;
        return 'recorded' in recordAnswer(tx, policy, answer, now);
      }),
  );
}

/**
 * Why an answer would be refused now, if it would be. It changes nothing, so
 * that a person is not asked about a call that they cannot answer for.
 */
export function objectionTo(
  ledger: Pick<Ledger, 'get'>,
  policy: Policy,
  answer: Pick<Answer, 'holdId' | 'decision' | 'approver'>,
  now: number,
): string | undefined {
  const hold = findHold(ledger, answer.holdId, now);
  return typeof hold === 'string' ? hold : objection(policy, answer, hold);
}

/** Whether this approver of the policy may answer for such a call. */
export function mayAnswer(
  policy: Policy,
  id: string,
  call: Pick<PendingHold, 'tool' | 'sub'>,
): boolean {
  const approver = { channel: 'separate-principal', id } as const;
  const answer = { decision: 'approve', approver } as const;
  return objection(policy, answer, { ...call, effect: 'change' }) === undefined;
}

/** The same for a hold, whether it is still open or not. */
export function mayAnswerHold(
  ledger: Pick<Ledger, 'get'>,
  policy: Policy,
  id: string,
  holdId: string,
): boolean {
  const call = ledger.get(
    `SELECT a.tool, a.sub
       FROM holds h JOIN actions a ON a.action_id = h.action_id
      WHERE h.hold_id = ?`,
    holdId,
  );
  return (
    call !== undefined &&
    mayAnswer(policy, id, {
      tool: call['tool'] as string,
      sub: call['sub'] as string,
    })
  );
}

function answering<T>(
  ledger: Ledger,
  policy: Policy,
  now: () => number,
  fn: (tx: LedgerTransaction) => T,
): T {
  return ledger.transaction((tx) => {
    assertActive(policy, tx);
    // A hold that expired by now is ended here, and nobody can answer it.
    settleOverdue(tx, now(), randomId('w'));
    return fn(tx);
  });
}

function recordAnswer(
  tx: LedgerTransaction,
  policy: Policy,
  answer: Answer,
  now: () => number,
): Answered {
  const { holdId, decision, approver, authorizationDigest } = answer;
  const hold = findHold(tx, holdId, now());
  if (typeof hold === 'string') return { refused: hold };
  const refused = objection(policy, answer, hold);
  if (refused !== undefined) return { refused };
  if (
    (decision === 'approve' || authorizationDigest !== undefined) &&
    !hexEqual(authorizationDigest ?? '', hold.authorizationDigest)
  ) {
    return {
      refused: 'the answer is about another call than this hold is for',
    };
  }

  const { actionId } = hold;
  const by =
    approver.channel === 'same-user' ? `os:${approver.user}` : approver.id;
  const decidedAt = now();
  tx.append({
    kind: 'approval',
    mode: hold.mode,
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
}

/** What an answer to a pending hold is checked against. */
interface PendingHold {
  readonly actionId: string;
  readonly authorizationDigest: string;
  readonly mode: Policy['mode'];
  readonly effect: 'read' | 'change';
  readonly tool: string;
  readonly sub: string;
}

/** The hold if it is pending, and otherwise why it has no answer to give. */
function findHold(
  ledger: Pick<Ledger, 'get'>,
  holdId: string,
  now: number,
): PendingHold | string {
  const hold = ledger.get(
    `SELECT h.action_id, h.state, h.authorization_digest, h.expires_at,
            a.mode, a.effect, a.tool, a.sub
       FROM holds h LEFT JOIN actions a ON a.action_id = h.action_id
      WHERE h.hold_id = ?`,
    holdId,
  );
  if (hold === undefined) return 'there is no such hold';
  // The action of a hold that ended can be forgotten by now, and the hold not.
  const state = hold['state'] as string;
  if (state !== 'pending') return `this hold is ${state} already`;
  // No transaction has ended it yet.
  if ((hold['expires_at'] as number) <= now) {
    return 'this hold is expired already';
  }
  return {
    actionId: hold['action_id'] as string,
    authorizationDigest: hold['authorization_digest'] as string,
    mode: hold['mode'] as Policy['mode'],
    effect: hold['effect'] as 'read' | 'change',
    tool: hold['tool'] as string,
    sub: hold['sub'] as string,
  };
}

/** Why this approver may not give this answer. */
function objection(
  policy: Policy,
  { decision, approver }: Pick<Answer, 'decision' | 'approver'>,
  call: Pick<PendingHold, 'tool' | 'effect' | 'sub'>,
): string | undefined {
  const allowed = entryOf(policy.tools, call.tool)?.approvers;
  if (approver.channel === 'same-user') {
    // Whoever can write the ledger may always say no.
    if (decision === 'deny') return undefined;
    if (
      call.effect === 'change' &&
      policy.approval?.sameUser !== SAME_USER_OPT_IN
    ) {
      return SAME_USER_REFUSED;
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
