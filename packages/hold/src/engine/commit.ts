import type { LedgerTransaction } from '../ledger/store.js';
import { activeDigest } from '../policy/activate.js';
import type { LoadedPolicy } from '../policy/current.js';
import type { Ruling } from '../policy/evaluate.js';
import { defaultsOf, parseDuration } from '../policy/schema.js';
import {
  authorizationDigest,
  type CallIdentity,
  STOP_EPOCH,
} from './digests.js';

/** One call, with everything that its decision rests on. */
export interface DecidedCall {
  readonly current: LoadedPolicy;
  readonly identity: CallIdentity;
  readonly tool: string;
  /** Frozen. What is digested, stored, shown and sent is this very value. */
  readonly arguments: unknown;
  readonly effect: 'read' | 'change';
  readonly ruling: Ruling;
  readonly definitionDigest: string;
  readonly intentKey: string;
}

/** Why a call is refused, and the rule that the client is told. */
export interface Refusal {
  readonly ruleId: string;
  /** A code of ADR-0026. */
  readonly reason:
    'policy' | 'malformed' | 'unknown-tool' | 'in-progress' | 'low-space';
}

/** The refusal by a rule that this package has and no policy can turn off. */
export const builtin = (
  reason: Exclude<Refusal['reason'], 'policy'>,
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

/** Whether the same call was committed and has no outcome yet. */
export function isInFlight(tx: LedgerTransaction, call: DecidedCall): boolean {
  const row = tx.get(
    "SELECT 1 FROM actions WHERE intent_key = ? AND state = 'committed' LIMIT 1",
    call.intentKey,
  );
  return row !== undefined;
}

/** The fields that every record about a call carries. */
export function onCall(call: DecidedCall, actionId: string) {
  const { mode, upstream } = call.current.policy;
  const { identity, tool } = call;
  return { mode, actionId, identity, upstream, tool };
}

export function refuse(
  tx: LedgerTransaction,
  call: DecidedCall,
  actionId: string,
  { ruleId, reason }: Refusal,
): void {
  tx.append({
    kind: 'refusal',
    ...onCall(call, actionId),
    ruleId,
    reason,
    policyDigest: call.current.digest,
    argumentsCommitment: tx.putPayload(actionId, 'arguments', call.arguments),
  });
}

/**
 * Records that the call is about to be sent. Every gate must have been checked
 * in this same transaction. Returns the time by which it has to be settled.
 *
 * @throws LedgerLowSpace, after which a refusal can still be recorded.
 */
export function commit(
  tx: LedgerTransaction,
  call: DecidedCall,
  actionId: string,
  { writer, now }: { readonly writer: string; readonly now: number },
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
      authorizationDigest: authorizationDigest(tx.actionKey(actionId), {
        ...fields,
        arguments: call.arguments,
        definitionDigest,
        policyDigest: current.digest,
      }),
    }),
    deadline: new Date(deadline).toISOString(),
    writer,
    argumentsCommitment: tx.putPayload(actionId, 'arguments', call.arguments),
  });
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
  return deadline;
}
