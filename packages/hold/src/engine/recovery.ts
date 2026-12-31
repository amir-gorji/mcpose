import type { LedgerTransaction } from '../ledger/store.js';
import type { Policy } from '../policy/schema.js';

/**
 * Settles every call whose owner had to be done with it by now. The owner was
 * killed or paused, and the call may have been sent, so the outcome is
 * `unknown`. Nobody settles a call before its deadline: until then its owner
 * can still be waiting for the answer. It also ends every hold that expired.
 *
 * Runs at the start of every transaction that writes. `own` names the call
 * that the transaction itself is about to settle, with what it saw.
 */
export function settleOverdue(
  tx: LedgerTransaction,
  now: number,
  writer: string,
  own?: string,
): void {
  const expired = tx.all(
    `SELECT h.hold_id, h.action_id, a.mode
       FROM holds h JOIN actions a ON a.action_id = h.action_id
      WHERE h.state IN ('pending', 'approved') AND h.expires_at <= ?
      ORDER BY h.expires_at, h.hold_id`,
    now,
  );
  for (const hold of expired) voidHold(tx, hold, 'expired', now);

  const overdue = tx.all(
    `SELECT action_id, mode FROM actions
      WHERE state = 'committed' AND deadline < ? AND action_id IS NOT ?
      ORDER BY deadline, action_id`,
    now,
    own ?? null,
  );
  for (const row of overdue) {
    const actionId = row['action_id'] as string;
    tx.append({
      kind: 'outcome',
      mode: row['mode'] as Policy['mode'],
      actionId,
      leg: 0,
      outcome: 'unknown',
      detail: 'deadline',
      settledBy: writer,
    });
    tx.run(
      `UPDATE actions SET state = 'unknown', detail = 'deadline', settled_at = ?
        WHERE action_id = ?`,
      now,
      actionId,
    );
  }
}

/**
 * Ends a hold that no call used, and with it the action that it held. `hold`
 * is a row with `hold_id` and `action_id` of the hold and `mode` of the action.
 */
export function voidHold(
  tx: LedgerTransaction,
  hold: ReturnType<LedgerTransaction['all']>[number],
  cause: 'expired' | 'policy-changed' | 'definition-changed' | 'not-needed',
  now: number,
): void {
  const holdId = hold['hold_id'] as string;
  const actionId = hold['action_id'] as string;
  const state = cause === 'expired' ? 'expired' : 'voided';
  tx.append({
    kind: 'void',
    mode: hold['mode'] as Policy['mode'],
    actionId,
    holdId,
    cause,
  });
  tx.run('UPDATE holds SET state = ? WHERE hold_id = ?', state, holdId);
  tx.run(
    'UPDATE actions SET state = ?, settled_at = ? WHERE action_id = ?',
    state,
    now,
    actionId,
  );
}

/** What the owner of a call saw after somebody else had settled it. */
export interface LateAnswer {
  readonly mode: Policy['mode'];
  readonly actionId: string;
  readonly observed: 'succeeded' | 'failed' | 'not-sent' | 'unknown';
  readonly detail: string | undefined;
  /** The result, when there is one that can be stored. */
  readonly result: unknown;
}

/**
 * Records an answer to a call that has its outcome already. An action has one
 * outcome only, so the answer comes after it: a success resolves an action
 * that nobody has resolved yet, and an answer that contradicts a resolution is
 * a conflict. A failure resolves nothing, which is left to a person.
 */
export function recordLateAnswer(
  tx: LedgerTransaction,
  { mode, actionId, observed, detail, result }: LateAnswer,
): void {
  tx.append({
    kind: 'late-answer',
    mode,
    actionId,
    observed,
    ...(detail !== undefined && { detail }),
    ...(result !== undefined && {
      resultCommitment: tx.putPayload(actionId, 'late-result', result),
    }),
  });

  const resolution = tx.get(
    'SELECT resolution FROM actions WHERE action_id = ?',
    actionId,
  )?.['resolution'] as 'succeeded' | 'failed' | null;
  if (resolution === null) {
    if (observed !== 'succeeded') return;
    tx.append({
      kind: 'resolution',
      mode,
      actionId,
      to: 'succeeded',
      by: 'late-answer',
    });
    tx.run(
      "UPDATE actions SET resolution = 'succeeded' WHERE action_id = ?",
      actionId,
    );
    return;
  }
  if (observed === 'unknown') return;
  // A call that was not sent has had no effect, as one that failed.
  if ((observed === 'succeeded') === (resolution === 'succeeded')) return;
  // The effect took place after all, so it counts against its limits again.
  const restored =
    observed === 'succeeded' &&
    tx.run(
      'UPDATE reservations SET released = 0 WHERE action_id = ? AND released = 1',
      actionId,
    ) > 0;
  tx.append({
    kind: 'conflict',
    mode,
    actionId,
    resolution,
    observed,
    reservationRestored: restored,
  });
}
