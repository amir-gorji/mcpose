import type { LedgerTransaction } from '../ledger/store.js';
import {
  defaultsOf,
  entryOf,
  parseDuration,
  type Policy,
} from '../policy/schema.js';
import type { DecidedCall, Opinion } from './commit.js';
import { longestSoFar } from './limits.js';
import { replaced } from './replaced.js';

const repeatWindowOf = (policy: Policy): number => {
  const { repeatWindow } = defaultsOf(policy);
  return repeatWindow === 0 ? 0 : parseDuration(repeatWindow)!;
};

const timeOf = (ms: unknown) => new Date(ms as number).toISOString();

/**
 * Asks a person about a call that may be a retry. Nothing in a call says that
 * it is one, so what the ledger knows about earlier calls has to do.
 *
 * A read and a tool that is there for recovery never get an opinion here: they
 * are how somebody finds out what happened, and undoes it.
 */
export function repeatFriction(
  tx: LedgerTransaction,
  call: DecidedCall,
  now: number,
): Opinion[] {
  const { current, effect, identity, intentKey, tool } = call;
  const { policy } = current;
  if (effect === 'read' || entryOf(policy.tools, tool)?.recovery === true) {
    return [];
  }
  const opinions: Opinion[] = [];

  // By tool and not by arguments, because a retry can come in other words. The
  // name of the upstream does not count: a policy can give it another one.
  const open = tx.all(
    `SELECT action_id, settled_at FROM actions
      WHERE state = 'unknown' AND resolution IS NULL
        AND tool = ? AND iss = ? AND sub = ?
      ORDER BY settled_at DESC, action_id`,
    tool,
    identity.iss,
    identity.sub,
  );
  const [newest] = open;
  if (newest) {
    const actionId = newest['action_id'] as string;
    const others = open.length === 1 ? '' : `, and ${open.length - 1} more`;
    opinions.push({
      decision: 'ask',
      ruleId: 'builtin.unknown-open',
      reason: `the outcome of action ${actionId} to this tool is unknown since ${timeOf(newest['settled_at'])}${others}`,
      forOperator: `the outcome of action ${actionId} is unknown${others}. Every call to this tool needs approval until somebody records what happened with: mcpose-hold resolve ${actionId} (--succeeded | --failed) --note <text>`,
    });
  }

  const repeatWindow = repeatWindowOf(policy);
  const before = replaced(tx);
  if (before && now < before.at + repeatWindow) {
    const at = timeOf(before.at);
    const until = timeOf(before.at + repeatWindow);
    opinions.push({
      decision: 'ask',
      ruleId: 'builtin.repeat',
      reason: `the ledger was replaced at ${at}, so it is not known whether this call repeats an earlier one`,
      forOperator: `the ledger was replaced at ${at}, so every call that changes something needs approval until ${until}`,
    });
  }
  // Also what a clock that was ahead has stamped with a time to come.
  const same =
    repeatWindow === 0
      ? undefined
      : tx.get(
          `SELECT action_id, coalesce(resolution, state) AS outcome,
                  coalesce(settled_at, committed_at) AS at, committed_at
             FROM actions
            WHERE intent_key = ? AND committed_at > ?
              AND state NOT IN ('failed', 'not-sent')
              AND resolution IS NOT 'failed'
            ORDER BY committed_at DESC, rowid DESC LIMIT 1`,
          intentKey,
          now - repeatWindow,
        );
  if (same) {
    const actionId = same['action_id'] as string;
    const until = timeOf((same['committed_at'] as number) + repeatWindow);
    opinions.push({
      decision: 'ask',
      ruleId: 'builtin.repeat',
      reason: `identical to action ${actionId}, ${same['outcome'] as string} at ${timeOf(same['at'])}. Send again?`,
      forOperator: `it repeats action ${actionId}, and such a call needs approval until ${until}`,
    });
  }
  return opinions;
}

/**
 * Forgets calls that no later call can repeat any more. An unknown outcome is
 * kept, resolved or not: an answer that comes late has to find it. A call
 * that has not ended has no `settled_at`.
 */
export function forgetEnded(
  tx: LedgerTransaction,
  policy: Policy,
  now: number,
): void {
  // As for limits, a policy with a shorter window must not make the ledger
  // forget what the next one looks for.
  const keep = longestSoFar(
    tx,
    'longest-repeat-window',
    repeatWindowOf(policy),
  );
  tx.run(
    `DELETE FROM actions
      WHERE settled_at <= ? AND coalesce(committed_at, created_at) <= ?
        AND state <> 'unknown'`,
    now - keep,
    now - keep,
  );
}
