import { randomId } from '../ids.js';
import type { Ledger } from '../ledger/store.js';
import type { Policy } from '../policy/schema.js';
import { settleOverdue } from './recovery.js';

/** A call that nobody knows the outcome of. */
export interface OpenUnknown {
  readonly actionId: string;
  readonly tool: string;
  readonly identity: string;
  /** When the outcome was recorded, in milliseconds since the epoch. */
  readonly since: number;
  /** Why it is unknown: a code of ADR-0026. */
  readonly detail: string;
}

/** Every unknown outcome without a resolution, the oldest first. */
export function openUnknowns(ledger: Ledger, now: number): OpenUnknown[] {
  return ledger.transaction((tx) => {
    // A call whose wrapper died is one of them, also when no other wrapper
    // has run since.
    settleOverdue(tx, now, randomId('w'));
    return tx
      .all(
        `SELECT action_id, tool, iss, sub, settled_at, detail FROM actions
          WHERE state = 'unknown' AND resolution IS NULL
          ORDER BY settled_at, action_id`,
      )
      .map((row) => ({
        actionId: row['action_id'] as string,
        tool: row['tool'] as string,
        identity: `${row['iss'] as string}/${row['sub'] as string}`,
        since: row['settled_at'] as number,
        detail: row['detail'] as string,
      }));
  });
}

/** What a person found out about a call. */
export interface Resolution {
  readonly actionId: string;
  readonly to: 'succeeded' | 'failed';
  readonly note: string;
  readonly by: `os:${string}`;
}

/**
 * Records what really happened to a call with an unknown outcome. As `failed`
 * it gives back what the call had reserved.
 *
 * `settleAfterMs` is how long the outcome has to be unknown before it can be
 * `failed`: until then the request can still wait at the server.
 */
export function resolveUnknown(
  ledger: Ledger,
  { actionId, to, note, by }: Resolution,
  { settleAfterMs, now }: { settleAfterMs: number; now: number },
): { readonly recorded: true } | { readonly refused: string } {
  return ledger.transaction((tx) => {
    settleOverdue(tx, now, randomId('w'));
    const action = tx.get(
      'SELECT state, resolution, mode, settled_at FROM actions WHERE action_id = ?',
      actionId,
    );
    if (action === undefined)
      return { refused: 'there is no such action, or it ended some time ago' };
    if (action['state'] !== 'unknown') {
      const state =
        action['state'] === 'committed'
          ? 'has no outcome yet'
          : `is ${action['state'] as string}`;
      return {
        refused: `this action ${state}, and only an unknown outcome can be resolved`,
      };
    }
    if (action['resolution'] !== null) {
      return {
        refused: `this action was resolved as ${action['resolution'] as string} already`,
      };
    }
    const from = (action['settled_at'] as number) + settleAfterMs;
    if (to === 'failed' && now < from) {
      return {
        refused: `this action cannot be resolved as failed before ${new Date(from).toISOString()}. The request can still wait at the server, so an effect that is not there yet can still come`,
      };
    }

    tx.append({
      kind: 'resolution',
      mode: action['mode'] as Policy['mode'],
      actionId,
      to,
      by,
      noteCommitment: tx.putPayload(actionId, 'note', note),
    });
    tx.run(
      'UPDATE actions SET resolution = ? WHERE action_id = ?',
      to,
      actionId,
    );
    if (to === 'failed') {
      tx.run(
        'UPDATE reservations SET released = 1 WHERE action_id = ?',
        actionId,
      );
    }
    return { recorded: true };
  });
}
