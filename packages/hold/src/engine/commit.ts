import type { LedgerTransaction } from '../ledger/store.js';
import { activeDigest } from '../policy/activate.js';
import type { LoadedPolicy } from '../policy/current.js';
import { combine, type Ruling } from '../policy/evaluate.js';
import { defaultsOf, parseDuration } from '../policy/schema.js';
import {
  authorizationDigest,
  type CallIdentity,
  STOP_EPOCH,
} from './digests.js';
import { type Reservation, reserve } from './limits.js';
import { forgetEnded } from './repeats.js';

/** One call, with everything that its decision rests on. */
export interface DecidedCall {
  readonly current: LoadedPolicy;
  readonly identity: CallIdentity;
  readonly tool: string;
  /** Frozen. What is digested, stored, shown and sent is this very value. */
  readonly arguments: unknown;
  readonly effect: 'read' | 'change';
  readonly ruling: Ruling;
  /** What an approver is told, from every source that says `ask`. */
  readonly reasons: readonly string[];
  readonly definitionDigest: string;
  /** The upstream's own words about the tool, from that same definition. */
  readonly description: string | undefined;
  readonly intentKey: string;
}

/** Why a call is refused, and the rule that the client is told. */
export interface Refusal {
  readonly ruleId: string;
  /** A code of ADR-0026. */
  readonly reason:
    | 'policy'
    | 'limit'
    | 'malformed'
    | 'unknown-tool'
    | 'in-progress'
    | 'low-space'
    | 'too-many-pending'
    | 'unshowable';
  /** For a limit, what the client is told about it. */
  readonly forClient?: string;
  /** What the operator is told, with the way to clear it. */
  readonly forOperator?: string;
}

/** What a source besides the policy's own rule says about a call. */
export type Opinion =
  | {
      readonly decision: 'ask';
      readonly ruleId: string;
      /** What an approver is told. */
      readonly reason: string;
      /** What the operator is told, with the way to clear it. */
      readonly forOperator?: string;
    }
  | {
      readonly decision: 'deny';
      readonly ruleId: string;
      readonly refusal: Refusal;
    };

/** The call with a decision that no opinion is stricter than. */
export function weighedWith(
  call: DecidedCall,
  opinions: readonly Opinion[],
): DecidedCall {
  return {
    ...call,
    ruling: opinions
      .map(({ decision, ruleId }): Ruling => ({ decision, ruleId }))
      .reduce(combine, call.ruling),
    reasons: [
      ...call.reasons,
      ...opinions.flatMap((o) => (o.decision === 'ask' ? [o.reason] : [])),
    ],
  };
}

/** The refusal by a rule that this package has and no policy can turn off. */
export const builtin = (
  reason: Exclude<Refusal['reason'], 'policy' | 'limit'>,
): Refusal => ({ ruleId: `builtin.${reason}`, reason });

/**
 * What the call was decided on is not what holds now. Nothing was recorded,
 * and it has to be decided again from the start.
 */
export class Outdated extends Error {
  override name = 'Outdated';
}

/** How long the owner of a call has, after its timeout, to record the end. */
const SETTLE_MARGIN_MS = 5_000;

export const upstreamTimeoutOf = ({ policy }: LoadedPolicy): number =>
  parseDuration(defaultsOf(policy).upstreamTimeout)!;

/** @throws Outdated */
export function assertUnchanged(
  tx: LedgerTransaction,
  call: DecidedCall,
  definitionDigest: string,
): void {
  if (activeDigest(tx) !== call.current.digest) {
    throw new Outdated('another policy is active');
  }
  if (definitionDigest !== call.definitionDigest) {
    throw new Outdated('the definition of the tool changed');
  }
}

/** Refuses a call when the same one was committed and has no outcome yet. */
export function inFlight(
  tx: LedgerTransaction,
  call: DecidedCall,
): Refusal | undefined {
  const row = tx.get(
    "SELECT action_id, deadline FROM actions WHERE intent_key = ? AND state = 'committed' LIMIT 1",
    call.intentKey,
  );
  if (row === undefined) return undefined;
  const until = new Date(row['deadline'] as number).toISOString();
  return {
    ...builtin('in-progress'),
    forOperator: `the identical action ${row['action_id'] as string} has no outcome yet, and gets one by ${until} at the latest`,
  };
}

/** The fields that every record about a call carries. */
export function onCall(call: DecidedCall, actionId: string) {
  const { mode, upstream } = call.current.policy;
  const { identity, tool } = call;
  return { mode, actionId, identity, upstream, tool };
}

/** `holdId` names the approved hold that the call tried to use, if any. */
export function refuse(
  tx: LedgerTransaction,
  call: DecidedCall,
  actionId: string,
  { ruleId, reason }: Refusal,
  holdId: string | undefined,
): void {
  tx.append({
    kind: 'refusal',
    ...onCall(call, actionId),
    ruleId,
    reason,
    policyDigest: call.current.digest,
    argumentsCommitment: tx.putPayload(actionId, 'arguments', call.arguments),
    ...(holdId !== undefined && { holdId }),
  });
}

/** An approved hold as far as its use is concerned. */
interface Approval {
  readonly holdId: string;
  readonly actionId: string;
  readonly authorizationDigest: string;
}

/**
 * Records that the call is about to be sent, and uses up the approval if it
 * needs one. Every gate must have been checked in this same transaction.
 * Returns the time by which the call has to be settled.
 *
 * @throws LedgerLowSpace, after which a refusal can still be recorded.
 */
export function commit(
  tx: LedgerTransaction,
  call: DecidedCall,
  actionId: string,
  {
    writer,
    now,
    approval,
    reservations,
  }: {
    readonly writer: string;
    readonly now: number;
    readonly approval: Approval | undefined;
    readonly reservations: readonly Reservation[];
  },
): number {
  const { current, definitionDigest, effect, ruling, tool } = call;
  const { mode } = current.policy;
  const deadline = now + upstreamTimeoutOf(current) + SETTLE_MARGIN_MS;
  const fields = onCall(call, actionId);
  tx.append({
    kind: 'intent',
    ...fields,
    leg: 0,
    effect,
    decision: ruling.decision,
    ruleId: ruling.ruleId,
    policyDigest: current.digest,
    definitionDigest,
    stopEpoch: STOP_EPOCH,
    // Observe mode authorizes nothing.
    ...(mode === 'enforce' && {
      authorizationDigest:
        approval?.authorizationDigest ??
        authorizationDigest(tx.actionKey(actionId), {
          ...fields,
          arguments: call.arguments,
          definitionDigest,
          policyDigest: current.digest,
        }),
    }),
    ...(approval && { holdId: approval.holdId }),
    ...(reservations.length > 0 && {
      limitIds: reservations.map(({ limitId }) => limitId).sort(),
    }),
    deadline: new Date(deadline).toISOString(),
    writer,
    argumentsCommitment: tx.putPayload(actionId, 'arguments', call.arguments),
  });
  reserve(tx, current.policy, actionId, reservations, now);
  if (approval) {
    const used =
      tx.run(
        "UPDATE holds SET state = 'consumed' WHERE hold_id = ? AND state = 'approved'",
        approval.holdId,
      ) +
      tx.run(
        `UPDATE actions SET state = 'committed', writer = ?, committed_at = ?,
           deadline = ? WHERE action_id = ? AND state = 'held'`,
        writer,
        now,
        deadline,
        actionId,
      );
    if (used !== 2) throw new Error('the approval was used already');
    forgetEnded(tx, current.policy, now);
    return deadline;
  }
  tx.run(
    `INSERT INTO actions (action_id, state, mode, effect, upstream, tool, iss,
       sub, intent_key, policy_digest, definition_digest, writer, created_at,
       committed_at, deadline)
     VALUES (?, 'committed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    actionId,
    mode,
    effect,
    fields.upstream,
    tool,
    call.identity.iss,
    call.identity.sub,
    call.intentKey,
    current.digest,
    definitionDigest,
    writer,
    now,
    now,
    deadline,
  );
  forgetEnded(tx, current.policy, now);
  return deadline;
}
