import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Keys } from '../keys.js';
import { payloadCommitment, type RecordInput } from '../ledger/format.js';
import {
  createLedger,
  type Ledger,
  LedgerError,
  LedgerLowSpace,
  type LedgerOptions,
  openLedger,
} from '../ledger/store.js';
import {
  checkpointLines,
  checkTrail,
  digestOf,
  newKeys,
  samples,
} from './ledger.helpers.js';

/** Every store has to pass this suite. A second one is a second entry. */
const stores = [{ store: 'SQLite', create: createLedger, open: openLedger }];

describe.each(stores)('the ledger contract: $store', ({ create, open }) => {
  let stateDir: string;
  let keys: Keys;
  let ledger: Ledger;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'mcpose-hold-ledger-'));
    keys = newKeys(stateDir);
    ledger = create({ stateDir, keys });
  });

  afterEach(() => {
    ledger.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const reopen = (options: Partial<LedgerOptions> = {}) => {
    ledger.close();
    ledger = open({ stateDir, keys, ...options });
  };
  const append = (...inputs: RecordInput[]) =>
    ledger.transaction((tx) => inputs.map((input) => tx.append(input)));
  const records = () => [...ledger.read()];
  const sealedSeqs = () =>
    checkTrail(ledger.read(), keys.publicKey, keys.subkey('chain'));
  const count = (table: string) =>
    ledger.get(`SELECT count(*) AS n FROM ${table}`)!['n'];

  /** Everything the ledger holds, to show that something changed nothing. */
  const everything = () => ({
    records: records(),
    checkpoints: checkpointLines(stateDir),
    tables: [
      'meta',
      'action_keys',
      'payloads',
      'actions',
      'holds',
      'reservations',
    ].map((table) => ledger.all(`SELECT * FROM ${table}`)),
  });

  const reserve = `INSERT INTO reservations
    (action_id, limit_id, scope_tag, amount, decimals, committed_at)
    VALUES (?, 'l', 't', '1', 0, 0)`;

  describe('creation', () => {
    it('writes a sealed genesis record', () => {
      const [genesis, ...rest] = records();
      expect(rest).toEqual([]);
      expect(genesis!.body).toEqual({
        v: 1,
        seq: 0,
        kind: 'genesis',
        at: expect.stringMatching(/^\d{4}-.*Z$/) as string,
        ledger: ledger.id,
        format: 't1',
        keyId: keys.keyId(),
        publicKeyFingerprint: keys.publicKeyFingerprint(),
      });
      expect(ledger.id).toMatch(/^[0-9a-f]{32}$/);
      expect(sealedSeqs()).toEqual([0]);
    });

    it('links to a previous ledger when given one', () => {
      const other = join(stateDir, 'other');
      const previous = {
        ledger: ledger.id,
        seq: 7,
        h: digestOf('head'),
        operator: 'os:dana',
        reason: 'damaged',
        limits: 'exhausted',
      } as const;
      const next = create({ stateDir: other, keys: newKeys(other), previous });
      expect([...next.read()][0]!.body['previous']).toEqual(previous);
      expect(next.id).not.toBe(ledger.id);
      next.close();
    });

    it('never touches a ledger that exists', () => {
      append(samples.start);
      const before = everything();
      expect(() => create({ stateDir, keys })).toThrow(LedgerError);
      expect(() => create({ stateDir, keys })).toThrow(/exists already/);
      expect(everything()).toEqual(before);
    });

    it('opens only a ledger that is there', () => {
      const stateDir = join(tmpdir(), 'mcpose-hold-no-such-directory');
      expect(() => open({ stateDir, keys })).toThrow(/there is no ledger/);
      expect(() => create({ stateDir, keys })).toThrow(LedgerError);
    });

    it('does not continue a ledger with other keys', () => {
      const other = newKeys(join(stateDir, 'other'));
      const mixed = { ...keys, keyId: () => other.keyId() };
      const swapped = {
        ...keys,
        publicKeyFingerprint: () => other.publicKeyFingerprint(),
      };
      for (const wrong of [mixed, swapped]) {
        expect(() => open({ stateDir, keys: wrong })).toThrow(/other keys/);
      }
    });
  });

  describe('the trail', () => {
    it('is one dense chain across commits and reopening', () => {
      expect(append(samples.start, samples.intent)).toMatchObject([
        { seq: 1 },
        { seq: 2 },
      ]);
      reopen();
      expect(append(samples.outcome)).toMatchObject([{ seq: 3 }]);
      expect(sealedSeqs()).toEqual([0, 2, 3]);
    });

    it('writes one checkpoint per commit, for its sealed record', () => {
      append(samples.start, samples.intent);
      append(samples.outcome);
      expect(checkpointLines(stateDir)).toEqual(
        records()
          .filter(({ seal }) => seal !== undefined)
          .map(({ seq, h, seal, body }) => ({
            ledger: ledger.id,
            seq,
            h,
            seal,
            at: body['at'],
          })),
      );
      expect(checkpointLines(stateDir)).toHaveLength(3);
    });

    it('takes the time from the given clock', () => {
      reopen({ now: () => Date.UTC(2027, 0, 18, 10, 2, 11, 418) });
      expect(append(samples.start)).toEqual([
        { seq: 1, at: '2027-01-18T10:02:11.418Z' },
      ]);
      expect(records()[1]!.body['at']).toBe('2027-01-18T10:02:11.418Z');
    });

    it('reads from a sequence number on, also past one batch', () => {
      append(...Array.from({ length: 450 }, () => samples.start));
      expect([...ledger.read(120)].map(({ seq }) => seq)).toEqual(
        Array.from({ length: 331 }, (_, i) => 120 + i),
      );
      expect([...ledger.read(451)]).toEqual([]);
      expect(sealedSeqs()).toEqual([0, 450]);
    });

    it('can be written while it is being read, and by another connection', () => {
      append(...Array.from({ length: 300 }, () => samples.start));
      const reader = ledger.read();
      reader.next();
      const second = open({ stateDir, keys });
      second.transaction((tx) => tx.append(samples.start));
      second.close();
      append(samples.start);
      expect([...reader].at(-1)!.seq).toBe(302);
    });
  });

  describe('what a record may hold', () => {
    it.each(Object.entries(samples))('accepts a %s record', (kind, input) => {
      append(input);
      const { v, seq, at, ledger: id, ...fields } = records()[1]!.body;
      expect(fields).toEqual(input);
      expect({ v, seq, id, kind: fields['kind'] }).toEqual({
        v: 1,
        seq: 1,
        id: ledger.id,
        kind,
      });
      expect(at).toBeTypeOf('string');
    });

    const { intent, outcome, approval, conflict, start } = samples;
    it.each<[string, object]>([
      ['an unknown kind', { ...start, kind: 'SECRET' }],
      ['an inherited name as the kind', { ...start, kind: 'toString' }],
      ['no kind', { mode: 'observe' }],
      ['a second genesis', { kind: 'genesis' }],
      ['the arguments', { ...intent, arguments: { password: 'SECRET' } }],
      [
        'a value for a commitment',
        { ...intent, argumentsCommitment: 'SECRET' },
      ],
      ['uppercase hex', { ...intent, policyDigest: 'A'.repeat(64) }],
      [
        'claims',
        { ...intent, identity: { iss: 'i', sub: 's', mail: 'SECRET' } },
      ],
      ['half an identity', { ...intent, identity: { iss: 'i' } }],
      ['an object as the tool', { ...intent, tool: { name: 'SECRET' } }],
      ['a missing field', { ...intent, tool: undefined }],
      ['no mode', { ...outcome, mode: undefined }],
      ['a mode on a policy record', { ...samples.policy, mode: 'observe' }],
      [
        'an unknown outcome without a detail',
        { ...outcome, detail: undefined },
      ],
      ['a reserved leg', { ...intent, leg: 1 }],
      ['unsorted limit ids', { ...intent, limitIds: ['b', 'a'] }],
      ['a repeated limit id', { ...intent, limitIds: ['a', 'a'] }],
      ['a local time', { ...intent, deadline: '2027-01-18T10:02:11+01:00' }],
      ['no time', { ...intent, deadline: 'SECRET' }],
      ['the reserved channel', { ...approval, channel: 'client-relayed' }],
      ['a text for a boolean', { ...conflict, reservationRestored: 'yes' }],
      ['an operator without its prefix', { ...samples.resolution, by: 'dana' }],
      ['a sequence number', { ...start, seq: 9 }],
      ['a time', { ...start, at: 'SECRET' }],
      ['a ledger id', { ...start, ledger: 'SECRET' }],
    ])('refuses %s and names no value', (_, input) => {
      const before = everything();
      let message = '';
      try {
        append(input as RecordInput);
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        ({ message } = error as Error);
      }
      expect(message).not.toBe('');
      expect(message).not.toContain('SECRET');
      expect(everything()).toEqual(before);
    });

    it('omits an optional field that is undefined', () => {
      append({ ...samples.start, upstreamServer: undefined } as never);
      expect(records()[1]!.body).not.toHaveProperty('upstreamServer');
    });
  });

  describe('a transaction', () => {
    it('leaves nothing when its function throws', () => {
      const before = everything();
      const boom = new Error('boom');
      expect(() =>
        ledger.transaction((tx) => {
          tx.putPayload('a-1', 'arguments', { id: 1 });
          tx.append(samples.intent);
          tx.run(reserve, 'a-1');
          tx.setMeta('policyDigest', 'p');
          throw boom;
        }),
      ).toThrow(boom);
      expect(everything()).toEqual(before);

      append(samples.start);
      expect(sealedSeqs()).toEqual([0, 1]);
    });

    it('returns what its function returns, and shows it its own writes', () => {
      expect(
        ledger.transaction((tx) => {
          tx.append(samples.start);
          tx.run(reserve, 'a-1');
          tx.run(reserve, 'a-2');
          return [
            tx.get('SELECT max(seq) AS seq FROM records')!['seq'],
            tx.all('SELECT action_id FROM reservations').length,
            tx.run('UPDATE reservations SET released = 1'),
            tx.run("DELETE FROM reservations WHERE action_id = 'a-1'"),
          ];
        }),
      ).toEqual([1, 2, 2, 1]);
    });

    it('commits state without a record, a seal or a checkpoint', () => {
      ledger.transaction((tx) => tx.run(reserve, 'a-1'));
      expect(count('reservations')).toBe(1);
      expect(sealedSeqs()).toEqual([0]);
      expect(checkpointLines(stateDir)).toHaveLength(1);
    });

    it('keeps values in meta, except the head', () => {
      const read = () =>
        ledger.get("SELECT v FROM meta WHERE k = 'policyDigest'")!['v'];
      ledger.transaction((tx) => tx.setMeta('policyDigest', 'p1'));
      expect(read()).toBe('p1');
      ledger.transaction((tx) => tx.setMeta('policyDigest', 'p2'));
      expect(read()).toBe('p2');
      expect(() => ledger.transaction((tx) => tx.setMeta('head', 'x'))).toThrow(
        TypeError,
      );
      append(samples.start);
    });

    it('is lost when a step failed, even if the function goes on', () => {
      const before = everything();
      expect(() =>
        ledger.transaction((tx) => {
          tx.append(samples.start);
          try {
            tx.append({ ...samples.start, writer: 7 } as never);
          } catch {
            // A caller that ignores the error.
          }
          expect(() => tx.append(samples.start)).toThrow(/"writer"/);
        }),
      ).toThrow(/"writer"/);
      expect(everything()).toEqual(before);
    });

    it('must be synchronous', async () => {
      const before = everything();
      expect(() =>
        ledger.transaction(async (tx) => {
          tx.append(samples.start);
          await Promise.resolve();
          tx.append(samples.start);
        }),
      ).toThrow(/synchronous/);
      await new Promise((resolve) => setImmediate(resolve));
      expect(everything()).toEqual(before);
    });

    it('cannot be nested, closed from inside, or used after it ended', () => {
      const nested = () =>
        ledger.transaction(() => ledger.transaction(() => 1));
      expect(nested).toThrow(/nested/);
      expect(() => ledger.transaction(() => ledger.close())).toThrow(/open/);
      const tx = ledger.transaction((tx) => tx);
      expect(() => tx.append(samples.start)).toThrow(/has ended/);
      expect(() => tx.get('SELECT 1')).toThrow(/has ended/);
      append(samples.start);
    });

    it.each([
      'DELETE FROM records',
      'UPDATE records SET h = 1',
      'INSERT INTO meta VALUES (1, 2)',
      'DELETE FROM payloads',
      'INSERT OR ROLLBACK INTO actions VALUES (1)',
      'UPDATE OR REPLACE holds SET state = 1',
      'COMMIT',
      'DROP TABLE actions',
      'SELECT 1',
      'UPDATE actions_by_state SET x = 1',
    ])('does not run %s', (sql) => {
      const before = everything();
      expect(() => ledger.transaction((tx) => tx.run(sql))).toThrow(TypeError);
      expect(everything()).toEqual(before);
    });

    it('answers only a SELECT as a query', () => {
      for (const sql of ['DELETE FROM records', 'PRAGMA user_version = 9']) {
        expect(() => ledger.get(sql)).toThrow(TypeError);
        expect(() => ledger.all(sql)).toThrow(TypeError);
        expect(() => ledger.transaction((tx) => tx.all(sql))).toThrow(
          TypeError,
        );
      }
    });
  });

  describe('a payload', () => {
    const payload = (
      actionId: string,
      part: 'arguments' | 'result',
      value: unknown,
    ) => ledger.transaction((tx) => tx.putPayload(actionId, part, value));

    it('is committed to under a key of its own action', () => {
      const value = { b: 'SECRET', a: [1, undefined, { c: null }] };
      const commitment = payload('a-1', 'arguments', value);
      const key = ledger.get('SELECT key FROM action_keys')!['key'];
      expect(key).toHaveLength(32);
      expect(ledger.get('SELECT body FROM payloads')).toMatchObject({
        body: '{"a":[1,null,{"c":null}],"b":"SECRET"}',
      });
      expect(
        payloadCommitment(key as Uint8Array, 'arguments', {
          a: [1, null, { c: null }],
          b: 'SECRET',
        }),
      ).toBe(commitment);
    });

    it('has another commitment for another part, value or action', () => {
      const commitments = [
        payload('a-1', 'arguments', { id: 1 }),
        payload('a-1', 'result', { id: 1 }),
        payload('a-2', 'arguments', { id: 1 }),
        payload('a-3', 'arguments', { id: 2 }),
        payload('a-3', 'result', { id: 1 }),
      ];
      expect(new Set(commitments).size).toBe(5);
      expect(count('action_keys')).toBe(3);

      const key = new Uint8Array(32);
      const of = (part: 'result' | 'note', value: number, k = key) =>
        payloadCommitment(k, part, value);
      expect(
        new Set([
          of('result', 1),
          of('note', 1),
          of('result', 2),
          of('result', 1, new Uint8Array(32).fill(1)),
        ]).size,
      ).toBe(4);
    });

    it('stays out of every record', () => {
      ledger.transaction((tx) => {
        const argumentsCommitment = tx.putPayload('a-1', 'arguments', {
          token: 'SECRET',
        });
        tx.append({ ...samples.intent, argumentsCommitment });
      });
      expect(JSON.stringify(records())).not.toContain('SECRET');
    });

    it('may be put again unchanged, and never replaced', () => {
      const first = payload('a-1', 'arguments', { a: 1, b: 2 });
      expect(payload('a-1', 'arguments', { b: 2, a: 1 })).toBe(first);
      expect(() => payload('a-1', 'arguments', { a: 'SECRET' })).toThrow(
        /^action a-1 already has a different payload for "arguments"$/,
      );
      expect(payload('a-1', 'arguments', { a: 1, b: 2 })).toBe(first);
    });

    it.each([[undefined], [{ n: 1n }], [NaN]])('cannot be %s', (value) => {
      expect(() => payload('a-1', 'arguments', value)).toThrow(TypeError);
      expect([count('payloads'), count('action_keys')]).toEqual([0, 0]);
    });

    it('is stored as it was when it was put', () => {
      let reads = 0;
      const shifty = { toJSON: () => ({ n: ++reads }) };
      const commitment = payload('a-1', 'arguments', shifty);
      const { body } = ledger.get('SELECT body FROM payloads')!;
      const { key } = ledger.get('SELECT key FROM action_keys')!;
      expect(
        payloadCommitment(
          key as Uint8Array,
          'arguments',
          JSON.parse(body as string),
        ),
      ).toBe(commitment);
    });

    it('gives the key of its action to other digests', () => {
      const key = ledger.transaction((tx) => tx.actionKey('a-1'));
      expect(key).toHaveLength(32);
      expect(payload('a-1', 'arguments', 1)).toBe(
        payloadCommitment(key, 'arguments', 1),
      );
      expect(ledger.transaction((tx) => tx.actionKey('a-1'))).toEqual(key);
      expect(ledger.transaction((tx) => tx.actionKey('a-2'))).not.toEqual(key);
    });
  });

  describe('low free space', () => {
    beforeEach(() => reopen({ reserveBytes: Infinity }));

    it('refuses an intent and records nothing', () => {
      const before = everything();
      expect(() =>
        ledger.transaction((tx) => {
          tx.putPayload('a-1', 'arguments', {});
          tx.append(samples.intent);
        }),
      ).toThrow(LedgerLowSpace);
      expect(everything()).toEqual(before);
    });

    it('still accepts every other kind', () => {
      const { intent, ...others } = samples;
      append(...Object.values(others));
      expect(() => append(intent)).toThrow(LedgerLowSpace);
      expect(sealedSeqs()).toEqual([0, Object.keys(others).length]);
    });

    it('leaves room to record the refusal in the same transaction', () => {
      ledger.transaction((tx) => {
        try {
          tx.append(samples.intent);
        } catch (error) {
          expect(error).toBeInstanceOf(LedgerLowSpace);
          tx.append(samples.refusal);
        }
      });
      expect(records()[1]!.body['kind']).toBe('refusal');
      expect(sealedSeqs()).toEqual([0, 1]);
    });
  });
});
