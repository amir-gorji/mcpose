import { canonicalJson } from '../canonical.js';
import { hmacHex, LABEL_LIMIT } from '../digest.js';
import type { LedgerQueries, LedgerTransaction } from '../ledger/store.js';
import { resolvePointer } from '../pointer.js';
import {
  entriesOf,
  entryOf,
  type Limit,
  parseDuration,
  type Policy,
} from '../policy/schema.js';
import type { DecidedCall, Opinion, Refusal } from './commit.js';
import type { CallIdentity } from './digests.js';
import { parseDecimal } from './decimal.js';
import { replaced } from './replaced.js';

/** What a call takes from one limit when it is sent. */
export interface Reservation {
  readonly limitId: string;
  readonly scopeTag: string;
  /** Scaled by `decimals`. */
  readonly amount: bigint;
  readonly decimals: number;
}

/** Longer amounts are no amounts, and would only cost time to add up. */
const MAX_AMOUNT_LENGTH = 100;

/**
 * What the limits of the tool say about a call, given what counts at this
 * moment. Everything is read from the arguments that will be sent.
 */
export function checkLimits(
  tx: LedgerTransaction,
  call: DecidedCall,
  subkey: Uint8Array,
  now: number,
): { opinions: Opinion[]; reservations: Reservation[] } {
  const { policy } = call.current;
  const opinions: Opinion[] = [];
  const reservations: Reservation[] = [];
  for (const limitId of entryOf(policy.tools, call.tool)?.limits ?? []) {
    const limit = entryOf(policy.limits, limitId)!;
    const reservation = reservationOf(call, limitId, limit, subkey);
    if ('opinion' in reservation) {
      opinions.push(reservation.opinion);
      continue;
    }
    reservations.push(reservation);
    // First, because an `askAbove` only asks, and a yes would open the limit.
    const opinion =
      usedUp(limitId, exhaustedUntil(tx, limit, now)) ??
      weigh(tx, limit, reservation, now);
    if (opinion) opinions.push(opinion);
  }
  return { opinions, reservations };
}

/**
 * Until when a limit counts as used up because this ledger replaced another
 * one, or undefined when it does not.
 */
export function exhaustedUntil(
  ledger: LedgerQueries,
  { window }: Limit,
  now: number,
): number | undefined {
  const before = replaced(ledger);
  if (!before?.limitsExhausted) return undefined;
  const until = before.at + parseDuration(window)!;
  return now < until ? until : undefined;
}

function usedUp(limitId: string, until: number | undefined) {
  if (until === undefined) return undefined;
  return denied(
    limitId,
    'limit',
    'Capacity returns later.',
    `this ledger replaced another one, and what was spent there is not known here, so the limit counts as used up until ${new Date(until).toISOString()}`,
  );
}

const ruleOf = (limitId: string) => `limits.${limitId}`;

const denied = (
  limitId: string,
  reason: Refusal['reason'],
  forClient: string,
  forOperator: string,
): Opinion => {
  const ruleId = ruleOf(limitId);
  const refusal = { ruleId, reason, forClient, forOperator };
  return { decision: 'deny', ruleId, refusal };
};

function reservationOf(
  { arguments: args, identity }: DecidedCall,
  limitId: string,
  { quantity, scope }: Limit,
  subkey: Uint8Array,
): Reservation | { readonly opinion: Opinion } {
  const unusable = (problem: string) => ({
    opinion: denied(limitId, 'malformed', `${problem}.`, problem),
  });

  let amount: bigint | undefined = 1n;
  let decimals = 0;
  if ('arg' in quantity) {
    const value = resolvePointer(args, quantity.arg);
    decimals = quantity.decimals;
    amount =
      typeof value === 'string' && value.length > MAX_AMOUNT_LENGTH
        ? undefined
        : parseDecimal(value, decimals);
    if (amount === undefined) {
      return unusable(
        `The amount at ${quantity.arg} is missing, or is not a plain number of zero or more with at most ${decimals} decimals`,
      );
    }
  }

  let owner: CallIdentity | string = identity;
  if ('arg' in scope) {
    const value = resolvePointer(args, scope.arg);
    if (typeof value !== 'string' && typeof value !== 'number') {
      return unusable(
        `The value at ${scope.arg} is missing, or is neither a text nor a number`,
      );
    }
    // A server that takes both 42 and "42" must not have two totals for them.
    owner = String(value);
  }
  return {
    limitId,
    scopeTag: scopeTag(subkey, limitId, owner),
    amount,
    decimals,
  };
}

/**
 * Stands for whom a limit counts, so that no argument value is in the state
 * tables. An identity and an argument value never have the same tag.
 */
function scopeTag(
  subkey: Uint8Array,
  limitId: string,
  owner: CallIdentity | string,
): string {
  return hmacHex(
    subkey,
    canonicalJson({ d: LABEL_LIMIT, v: 1, limit: limitId, scope: owner }),
  );
}

/**
 * The exact sum of rows with `amount`, `decimals` and `times`, and the scale
 * that it is in. An earlier policy may have counted the same limit with other
 * decimals.
 */
function addUp(
  rows: ReturnType<LedgerTransaction['all']>,
  decimals: number,
): { scaled: (value: bigint, decimals: number) => bigint; sum: bigint } {
  const scale = Math.max(decimals, ...rows.map((r) => r['decimals'] as number));
  const scaled = (value: bigint, by: number) =>
    value * 10n ** BigInt(scale - by);
  const sum = rows.reduce(
    (total, row) =>
      total +
      scaled(BigInt(row['amount'] as string), row['decimals'] as number) *
        BigInt(row['times'] as number),
    0n,
  );
  return { scaled, sum };
}

/** What one scope of a limit has used up. */
export interface Usage {
  /** The keyed tag of the scope, which says nothing about its value. */
  readonly scopeTag: string;
  /** In whole percent of the ceiling, rounded down. */
  readonly percent: number;
}

/** What counts against a limit at this moment, the busiest scope first. */
export function usageOf(
  ledger: LedgerQueries,
  limitId: string,
  { quantity, window, max }: Limit,
  now: number,
): Usage[] {
  const decimals = 'arg' in quantity ? quantity.decimals : 0;
  const rows = ledger.all(
    `SELECT scope_tag, amount, decimals, count(*) AS times
       FROM reservations
      WHERE limit_id = ? AND committed_at > ? AND released = 0
      GROUP BY scope_tag, amount, decimals`,
    limitId,
    now - parseDuration(window)!,
  );
  const byScope = new Map<string, typeof rows>();
  for (const row of rows) {
    const scopeTag = row['scope_tag'] as string;
    byScope.set(scopeTag, [...(byScope.get(scopeTag) ?? []), row]);
  }
  return [...byScope]
    .map(([scopeTag, own]) => {
      const { scaled, sum } = addUp(own, decimals);
      const ceiling = scaled(parseDecimal(max, decimals)!, decimals);
      // Under a ceiling of zero nothing has room, whatever was used.
      const percent = ceiling === 0n ? 100 : Number((sum * 100n) / ceiling);
      return { scopeTag, percent };
    })
    .sort(
      (a, b) => b.percent - a.percent || (a.scopeTag < b.scopeTag ? -1 : 1),
    );
}

/** Whether the limit has room for the reservation, or asks a person first. */
function weigh(
  tx: LedgerTransaction,
  { quantity, window, max, askAbove }: Limit,
  { limitId, scopeTag: tag, amount, decimals }: Reservation,
  now: number,
): Opinion | undefined {
  // Also what a clock that was ahead has stamped with a time to come.
  const since = now - parseDuration(window)!;
  const rows = tx.all(
    `SELECT amount, decimals, count(*) AS times, min(committed_at) AS oldest
       FROM reservations
      WHERE limit_id = ? AND scope_tag = ? AND committed_at > ? AND released = 0
      GROUP BY amount, decimals`,
    limitId,
    tag,
    since,
  );
  const { scaled, sum } = addUp(rows, decimals);
  const own = scaled(amount, decimals);
  const total = sum + own;
  const passes = (ceiling: string, reached: bigint) =>
    reached > scaled(parseDecimal(ceiling, decimals)!, decimals);

  const unit = 'arg' in quantity ? quantity.unit : 'calls';
  if (passes(max, own)) {
    return denied(
      limitId,
      'limit',
      'This call alone is more than the limit allows, so waiting does not help.',
      `the call alone is above the limit of ${max} ${unit} in ${window}`,
    );
  }
  if (passes(max, total)) {
    const oldest = Math.min(...rows.map((row) => row['oldest'] as number));
    const leaves = new Date(oldest + (now - since)).toISOString();
    const { unknown } = tx.get(
      `SELECT count(*) AS unknown FROM reservations r
         JOIN actions a ON a.action_id = r.action_id
        WHERE r.limit_id = ? AND r.scope_tag = ? AND r.committed_at > ?
          AND a.state = 'unknown' AND a.resolution IS NULL`,
      limitId,
      tag,
      since,
    )!;
    return denied(
      limitId,
      'limit',
      'Capacity returns as earlier calls leave the window.',
      `the limit of ${max} ${unit} in ${window} has no room for it. The oldest call that counts leaves the window at ${leaves}${unknown === 0 ? '' : `. Calls with an unknown outcome among them: ${unknown as number}. To see and resolve them, run: mcpose-hold resolve --list`}`,
    );
  }
  if (askAbove !== undefined && passes(askAbove, total)) {
    return {
      decision: 'ask',
      ruleId: ruleOf(limitId),
      reason: `the running total would pass the askAbove of limit ${limitId}`,
    };
  }
  return undefined;
}

/**
 * Takes the quantities of a call that is being committed. They count from now
 * on, whatever becomes of the call, until it provably did not run.
 */
export function reserve(
  tx: LedgerTransaction,
  policy: Policy,
  actionId: string,
  reservations: readonly Reservation[],
  now: number,
): void {
  if (reservations.length === 0) return;
  const { at } = tx.get('SELECT max(committed_at) AS at FROM reservations')!;
  const newest = (at as number | null) ?? now;
  for (const { limitId, scopeTag: tag, amount, decimals } of reservations) {
    tx.run(
      `INSERT INTO reservations (action_id, limit_id, scope_tag, amount,
         decimals, committed_at) VALUES (?, ?, ?, ?, ?, ?)`,
      actionId,
      limitId,
      tag,
      String(amount),
      decimals,
      // While the clock is behind, a reservation would get a time that is over
      // too early once the clock is right again.
      Math.max(now, newest),
    );
  }

  // The longest window of any policy so far: a policy that is active for an
  // hour must not take away what the one before and after it adds up.
  const windows = entriesOf(policy.limits).map(([, { window }]) =>
    parseDuration(window)!,
  );
  const keep = longestSoFar(tx, 'longest-limit-window', Math.max(...windows));
  tx.run(
    'DELETE FROM reservations WHERE committed_at <= ?',
    // One wrong moment of the clock removes nothing.
    Math.min(now, newest) - keep,
  );
}

/** The longest duration that was ever given for this key, this one included. */
export function longestSoFar(
  tx: LedgerTransaction,
  key: string,
  ms: number,
): number {
  const known = Number(
    tx.get('SELECT v FROM meta WHERE k = ?', key)?.['v'] ?? 0,
  );
  if (ms > known) tx.setMeta(key, String(ms));
  return Math.max(ms, known);
}
