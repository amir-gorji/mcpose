import type { KeyObject } from 'node:crypto';
import { type DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { hexEqual } from '../digest.js';
import { verifySeal } from '../keys.js';
import { MAX_NAME_LENGTH } from '../policy/schema.js';
import { verifyTrail } from '../verify.js';
import {
  chainHash,
  type KnownBody,
  type LedgerRecord,
  readBody,
  readRecord,
  sealPreimage,
} from './format.js';

// Reads a ledger that may be damaged or changed. Nothing here writes, and a
// part that cannot be read is skipped and never repaired.

const BATCH = 200;

/** A record, or `null` where there should be one and none can be read. */
type Found = LedgerRecord | null;

/**
 * The records in their order, with a `null` where some are missing. An error in
 * the middle costs only the records that it covers. `lastKnown` is the number
 * of a record that was there once, and the search goes on at least until then.
 */
export function* recordsIn(
  db: DatabaseSync,
  lastKnown = -1,
): Generator<Found, void, undefined> {
  const query = (where: string, ...params: SQLInputValue[]) =>
    attempt(() => db.prepare(`${SELECT} ${where}`).all(...params));

  let expected = 0;
  for (let from = 0; ;) {
    const to = from + BATCH - 1;
    // A batch fails as a whole, and then each record is looked up by itself.
    const rows =
      query('seq BETWEEN ? AND ? ORDER BY seq', from, to) ??
      Array.from({ length: BATCH }, (_, i) => from + i).flatMap(
        (seq) => query('seq = ?', seq) ?? [],
      );
    for (const row of rows) {
      const seq = row['seq'] as number;
      if (seq !== expected) yield null;
      yield toRecord(row);
      expected = seq + 1;
    }
    if (rows.length > 0 || to < lastKnown) {
      from = to + 1;
      continue;
    }
    const next = query('seq > ? ORDER BY seq LIMIT 1', to)?.[0];
    if (next === undefined) break;
    from = next['seq'] as number;
  }
  if (expected <= lastKnown) yield null;
}

const SELECT = 'SELECT seq, body, h, m, seal FROM records WHERE';

function toRecord(row: Record<string, unknown>): Found {
  const { seq, body, h, m, seal } = row;
  return (
    attempt(() =>
      readRecord({
        seq,
        body: JSON.parse(body as string) as unknown,
        h,
        m,
        ...(seal !== null && { seal }),
      }),
    ) ?? null
  );
}

function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** The last sealed record of the part that verifies from the start on. */
export interface VerifiedPart {
  readonly ledger: string;
  readonly seq: number;
  readonly h: string;
  /** Whether nothing comes after it. */
  readonly isAll: boolean;
  /** The digest of the policy that was active there. */
  readonly policyDigest: string | undefined;
}

/** Undefined when not even the first record verifies. */
export async function verifiedPart(
  records: Iterable<Found>,
  publicKey: KeyObject,
): Promise<VerifiedPart | undefined> {
  let sealed: Omit<VerifiedPart, 'isAll'> | undefined;
  let policyDigest: string | undefined;
  const result = await verifyTrail(
    (function* () {
      for (const record of records) {
        yield record;
        // The verifier comes back only when it has accepted the record.
        const { seq, body, h, seal } = record!;
        if (body['kind'] === 'policy') {
          policyDigest = body['policyDigest'] as string;
        }
        if (seal === undefined) continue;
        sealed = { ledger: body['ledger'] as string, seq, h, policyDigest };
      }
    })(),
    { publicKey },
  );
  return sealed && { ...sealed, isAll: result.ok };
}

/** A call that nobody knows the outcome of, for the next ledger. */
export type OpenCall = Omit<Extract<KnownBody, { kind: 'carried' }>, 'kind'>;

/**
 * Every call in a ledger that may still have an unknown outcome, in doubt one
 * too many. A call is open as soon as anything says so, also a record that
 * does not verify or a row of the state tables. It is closed only by a record
 * that the signing key vouches for, so that nobody can close one by changing
 * the file.
 *
 * `now` is the time to give for a call that has no outcome at all. What comes
 * up to `verifiedSeq` was verified before, and its seals are not checked again.
 */
export function openCalls(
  db: DatabaseSync,
  records: Iterable<Found>,
  {
    ledger,
    verifiedSeq,
    publicKey,
    now,
  }: {
    readonly ledger: string;
    readonly verifiedSeq: number;
    readonly publicKey: KeyObject;
    readonly now: number;
  },
): OpenCall[] {
  const noOutcome = {
    since: new Date(now).toISOString(),
    detail: 'ledger-replaced',
  };
  const open = new Map<string, OpenCall>();
  for (const call of openInState(db, noOutcome)) open.set(call.actionId, call);

  /** What the records since the last seal close, once the next seal is good. */
  let closing: string[] = [];
  let prev: string | undefined = '';
  for (const record of records) {
    if (record === null) {
      closing = [];
      prev = undefined;
      continue;
    }
    const { seq, h, seal } = record;
    const body = bodyOf(record);
    const isLinked =
      prev !== undefined && hexEqual(h, chainHash(prev, record.body));
    if (!isLinked) closing = [];
    prev = h;

    switch (body?.kind) {
      case 'intent': {
        const { actionId, mode, identity, upstream, tool, effect } = body;
        const { policyDigest, definitionDigest } = body;
        const call = { actionId, mode, identity, upstream, tool, effect };
        const digests = { policyDigest, definitionDigest };
        open.set(actionId, { ...call, ...digests, ...noOutcome });
        break;
      }
      case 'carried': {
        const { actionId, mode, identity, upstream, tool, effect } = body;
        const { policyDigest, definitionDigest, since, detail } = body;
        const call = { actionId, mode, identity, upstream, tool, effect };
        const rest = { policyDigest, definitionDigest, since, detail };
        open.set(actionId, { ...call, ...rest });
        break;
      }
      case 'outcome': {
        const { actionId, outcome, detail } = body;
        const call = open.get(actionId);
        if (outcome !== 'unknown') {
          // Only a record that follows from the one before is under the seal.
          if (isLinked) closing.push(actionId);
        } else if (call) {
          const since = record.body['at'] as string;
          open.set(actionId, { ...call, since, detail: detail! });
        }
        break;
      }
      case 'resolution':
        if (isLinked) closing.push(body.actionId);
        break;
      default:
        break;
    }
    if (
      isLinked &&
      seal !== undefined &&
      (seq <= verifiedSeq ||
        verifySeal(sealPreimage(ledger, seq, h), seal, publicKey))
    ) {
      for (const actionId of closing) open.delete(actionId);
      closing = [];
    }
  }
  return [...open.values()].filter(isCarriable);
}

/** The body when it is one of this format, whoever wrote it. */
function bodyOf({ body }: LedgerRecord): KnownBody | undefined {
  const { knownKind, bad } = readBody(body);
  return knownKind && bad === undefined
    ? (body as unknown as KnownBody)
    : undefined;
}

function openInState(
  db: DatabaseSync,
  noOutcome: { since: string; detail: string },
): OpenCall[] {
  const rows =
    attempt(() =>
      db
        .prepare(
          `SELECT * FROM actions
            WHERE state IN ('committed', 'unknown') AND resolution IS NULL`,
        )
        .all(),
    ) ?? [];
  return rows.map((row) => {
    const settledAt = new Date(row['settled_at'] as number);
    const isSettled =
      row['state'] === 'unknown' && !Number.isNaN(settledAt.getTime());
    // Whether the values fit is checked when all calls are known.
    return {
      actionId: row['action_id'],
      mode: row['mode'],
      identity: { iss: row['iss'], sub: row['sub'] },
      upstream: row['upstream'],
      tool: row['tool'],
      effect: row['effect'],
      policyDigest: row['policy_digest'],
      definitionDigest: row['definition_digest'],
      since: isSettled ? settledAt.toISOString() : noOutcome.since,
      detail: row['detail'] ?? noOutcome.detail,
    } as OpenCall;
  });
}

/** Whether a record can hold the call. Somebody may have changed the file. */
function isCarriable(call: OpenCall): boolean {
  const at = new Date(0).toISOString();
  const common = { v: 1, seq: 0, at, ledger: '0'.repeat(32) };
  const { bad } = readBody({ ...common, kind: 'carried', ...call });
  const { actionId, identity, upstream, tool, detail } = call;
  return (
    bad === undefined &&
    [actionId, identity.iss, identity.sub, upstream, tool, detail].every(
      (text) => text.length <= MAX_NAME_LENGTH,
    )
  );
}
