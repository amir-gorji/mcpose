// The fault points of a held and approved call. A hook runs at each, and the
// engine knows nothing of it: the hooks sit on the two things that the engine
// is given, its ledger and its upstream. So the shipped command has no switch
// to reach them, and no code for them either.
import type { Ledger, LedgerTransaction } from '../../src/ledger/store.js';
import type { Upstream } from '../../src/mcp/upstream.js';

export const POINTS = [
  'before-hold',
  'after-hold',
  'during-approval',
  /** All gates have passed, and nothing of the commit is written yet. */
  'before-commit',
  /** Everything of the commit is written, and it is not committed. */
  'during-commit',
  /** The intent is durable, and nothing is sent. */
  'after-commit',
  /** The request is in the pipe to the upstream. */
  'after-write',
  /** The answer is here, and nothing of it is recorded. */
  'after-answer',
  /** The outcome is durable, and the client has no reply. */
  'after-outcome',
] as const;

/** Here the upstream is killed, and not the wrapper. */
export const UPSTREAM_POINTS = [
  /** It has acted, and has not said so. */
  'upstream-before-answer',
  /** Its answer is here, and nothing of it is recorded. */
  'upstream-after-answer',
] as const;

export type Point = (typeof POINTS)[number] | (typeof UPSTREAM_POINTS)[number];

export type Faults = Partial<Record<Point, () => void>>;

type RecordInput = Parameters<LedgerTransaction['append']>[0];

/** The same ledger, with the hooks that are about its records. */
export function ledgerWithFaults(ledger: Ledger, faults: Faults): Ledger {
  return {
    id: ledger.id,
    get: (sql, ...params) => ledger.get(sql, ...params),
    all: (sql, ...params) => ledger.all(sql, ...params),
    read: (fromSeq) => ledger.read(fromSeq),
    close: () => ledger.close(),
    transaction(fn) {
      const appended: RecordInput[] = [];
      const has = (kind: RecordInput['kind']) =>
        appended.some((record) => record.kind === kind);
      const result = ledger.transaction((tx) => {
        const result = fn({
          ...tx,
          append(record) {
            if (record.kind === 'hold') faults['before-hold']?.();
            if (record.kind === 'intent') faults['before-commit']?.();
            appended.push(record);
            return tx.append(record);
          },
        });
        if (has('approval')) faults['during-approval']?.();
        if (has('intent')) faults['during-commit']?.();
        return result;
      });
      if (has('hold')) faults['after-hold']?.();
      if (has('intent')) faults['after-commit']?.();
      if (has('outcome')) faults['after-outcome']?.();
      return result;
    },
  };
}

/** The same upstream, with the hooks that are about a call to it. */
export function upstreamWithFaults(
  upstream: Upstream,
  faults: Faults,
): Upstream {
  const call = upstream.call.bind(upstream);
  upstream.call = async (params, options) => {
    const observation = await call(params, {
      ...options,
      isLate() {
        const isLate = options.isLate?.() ?? false;
        if (!isLate) {
          // This is asked last. The request is written in the same turn.
          setImmediate(() => {
            faults['after-write']?.();
            faults['upstream-before-answer']?.();
          });
        }
        return isLate;
      },
    });
    faults['after-answer']?.();
    faults['upstream-after-answer']?.();
    return observation;
  };
  return upstream;
}
