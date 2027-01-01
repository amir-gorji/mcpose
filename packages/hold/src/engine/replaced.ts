import type { KnownBody } from '../ledger/format.js';
import type { LedgerQueries } from '../ledger/store.js';

/** A ledger that took the place of another one. */
export interface Replaced {
  /** When it did, in milliseconds since the epoch. */
  readonly at: number;
  /** Whether limits count as used up until their window has passed once. */
  readonly limitsExhausted: boolean;
}

/**
 * What the first record says about a ledger before this one. What was spent and
 * sent there is not known here, so limits and repeats have to assume the worst
 * for a while. It is read from the trail, which cannot be changed unseen, and
 * not from the state tables.
 */
export function replaced(ledger: LedgerQueries): Replaced | undefined {
  const row = ledger.get('SELECT body FROM records WHERE seq = 0');
  const genesis = JSON.parse(row!['body'] as string) as KnownBody & {
    at: string;
  };
  if (genesis.kind !== 'genesis' || !genesis.previous) return undefined;
  return {
    at: Date.parse(genesis.at),
    limitsExhausted: genesis.previous.limits !== 'reset',
  };
}
