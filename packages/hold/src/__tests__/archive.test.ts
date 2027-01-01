import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openCalls, recordsIn } from '../ledger/archive.js';
import {
  chainHash,
  type LedgerRecord,
  sealPreimage,
} from '../ledger/format.js';
import { SCHEMA } from '../ledger/schema.js';
import { digestOf, samples } from './ledger.helpers.js';

const LEDGER = '0'.repeat(32);
const AT = '2027-01-18T10:00:00.000Z';
const NOW = Date.parse('2027-01-19T10:00:00.000Z');

const newKey = () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  return createPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' }));
};
const own = newKey();
const foreign = newKey();

type Body = Record<string, unknown>;
type Line = LedgerRecord | null;

/** A record after `prev`, sealed unless told otherwise. */
function record(
  seq: number,
  prev: string,
  given: Body,
  key: typeof own | null = own,
): LedgerRecord {
  const body = { v: 1, seq, at: AT, ledger: LEDGER, ...given };
  const h = chainHash(prev, body);
  const seal =
    key && sign(null, Buffer.from(sealPreimage(LEDGER, seq, h)), key);
  return {
    ...{ seq, body, h, m: digestOf('m') },
    ...(seal && { seal: seal.toString('base64') }),
  };
}

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
});
afterEach(() => db.close());

describe('a call that has an intent', () => {
  const intent = record(0, '', samples.intent);
  const outcome = { ...samples.outcome, outcome: 'succeeded' } as Body;
  delete outcome['detail'];
  const { resolution, start } = samples;
  /** The record with another body, under the hash that it had. */
  const rewritten = (line: LedgerRecord, body: Body): LedgerRecord => ({
    ...line,
    body: { ...record(line.seq, '', body).body },
  });
  const open = (lines: Line[], verifiedSeq = -1) =>
    openCalls(db, lines, {
      ledger: LEDGER,
      verifiedSeq,
      publicKey: createPublicKey(own),
      now: NOW,
    }).map(({ actionId }) => actionId);

  it.each([
    ['an outcome', outcome],
    ['a resolution', resolution],
  ])('is over with %s that is sealed', (_, end) => {
    expect(open([intent])).toEqual(['a-1']);
    expect(open([intent, record(1, intent.h, end)])).toEqual([]);
    // The seal of a commit is on its last record.
    const first = record(1, intent.h, end, null);
    expect(open([intent, first, record(2, first.h, start)])).toEqual([]);
  });

  describe.each([
    ['an outcome', outcome],
    ['a resolution', resolution],
  ])('is not over with %s', (_, end) => {
    const ended = record(1, intent.h, end, null);
    const other = record(1, intent.h, start);
    const spoiled = record(2, digestOf('x'), start, null);

    it.each<[string, Line[]]>([
      ['without a seal', [intent, ended]],
      [
        'under the seal of another key',
        [intent, record(1, intent.h, end, foreign)],
      ],
      [
        'that was put in the place of another record',
        [intent, rewritten(other, end), record(2, other.h, start)],
      ],
      [
        'before a record that is missing',
        [intent, ended, null, record(3, ended.h, start)],
      ],
      [
        'before a record that does not follow',
        [intent, ended, spoiled, record(3, spoiled.h, start)],
      ],
      [
        'that is malformed',
        [intent, record(1, intent.h, { ...end, mode: 'maybe' })],
      ],
    ])('%s', (_, lines) => {
      expect(open(lines)).toEqual(['a-1']);
    });
  });

  it('is over with a seal that was checked before, and with no later one', () => {
    const unchecked = record(1, intent.h, outcome, foreign);
    expect(open([intent, unchecked], 1)).toEqual([]);
    expect(open([intent, unchecked], 0)).toEqual(['a-1']);
  });
});

describe('a call in the state tables', () => {
  const insert = (actionId: string, more: Body = {}) => {
    const row: Body = {
      ...{ action_id: actionId, state: 'unknown', mode: 'enforce' },
      ...{ effect: 'change', upstream: 'infra', tool: 'send' },
      ...{ iss: 'local', sub: 'ops-agent', intent_key: 'k' },
      ...{ policy_digest: digestOf('p'), definition_digest: digestOf('d') },
      ...{ created_at: 1, settled_at: Date.parse(AT), detail: 'timeout' },
      ...more,
    };
    const names = Object.keys(row);
    db.prepare(
      `INSERT INTO actions (${names.join()}) VALUES (${names.map(() => '?').join()})`,
    ).run(...(Object.values(row) as (string | number | null)[]));
  };
  const open = () =>
    openCalls(db, [], {
      ledger: LEDGER,
      verifiedSeq: -1,
      publicKey: createPublicKey(own),
      now: NOW,
    });

  it('is open from the time of its outcome, or from now without one', () => {
    insert('a-1');
    insert('a-2', { state: 'committed', settled_at: null, detail: null });
    insert('a-3', { state: 'succeeded' });
    insert('a-4', { resolution: 'failed' });
    const now = new Date(NOW).toISOString();
    const calls = open().sort((a, b) => (a.actionId < b.actionId ? -1 : 1));
    expect(calls).toEqual([
      expect.objectContaining({
        actionId: 'a-1',
        since: AT,
        detail: 'timeout',
      }),
      expect.objectContaining({
        actionId: 'a-2',
        since: now,
        detail: 'ledger-replaced',
      }),
    ]);
  });

  it('is left out when no record can hold it', () => {
    insert('a-1', { tool: 'x'.repeat(256) });
    insert('a-2', { tool: 'x'.repeat(257) });
    insert('a-3', { policy_digest: 'none' });
    expect(open().map(({ actionId }) => actionId)).toEqual(['a-1']);
  });
});

describe('the records of a damaged file', () => {
  const add = (seq: number, body?: string) => {
    const line = record(seq, '', samples.start);
    db.prepare('INSERT INTO records VALUES (?, ?, ?, ?, ?)').run(
      ...[seq, body ?? JSON.stringify(line.body), line.h, line.m],
      line.seal!,
    );
  };
  const found = (lastKnown?: number) =>
    [...recordsIn(db, lastKnown)].map((line) => line && line.seq);

  it('come with a mark where some are missing or cannot be read', () => {
    for (const seq of [0, 1, 3, 199, 200, 950]) add(seq);
    add(951, 'x');
    const all = [0, 1, null, 3, null, 199, 200, null, 950, null];
    expect(found()).toEqual(all);
    expect(found(951)).toEqual(all);
    // The newest ones were there once.
    expect(found(952)).toEqual([...all, null]);
  });

  it('are none in an empty file', () => {
    expect(found()).toEqual([]);
    expect(found(0)).toEqual([null]);
    expect(found(500)).toEqual([null]);
  });
});
