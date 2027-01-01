import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine, type Observation, type Reply } from '../engine/engine.js';
import type { Keys } from '../keys.js';
import { createLedger, type Ledger, openLedger } from '../ledger/store.js';
import { activatePolicy } from '../policy/activate.js';
import type { Policy } from '../policy/schema.js';
import { verifyTrail } from '../verify.js';
import { digestOf, newKeys } from './ledger.helpers.js';

const T0 = Date.parse('2027-01-18T10:00:00.000Z');
/** The upstream timeout of the policy below, and the margin of 5 seconds. */
const DEADLINE = T0 + 35_000;

const policy: Policy = {
  version: 1,
  mode: 'observe',
  identity: 'ops-agent',
  upstream: 'infra',
  defaults: { upstreamTimeout: '30s' },
  tools: { look: { effect: 'read', decision: 'allow' } },
};

let stateDir: string;
let keys: Keys;
let now: number;
let ledgers: Ledger[];

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'mcpose-hold-recovery-'));
  keys = newKeys(stateDir);
  now = T0;
  ledgers = [];
  const ledger = createLedger({ stateDir, keys, now: () => now });
  activatePolicy(policy, ledger, 'os:test');
  ledger.close();
});
afterEach(() => {
  for (const ledger of ledgers) ledger.close();
  rmSync(stateDir, { recursive: true, force: true });
});

/** A wrapper as far as the ledger is concerned: its own connection and id. */
function newProcess() {
  const ledger = openLedger({ stateDir, keys, now: () => now });
  ledgers.push(ledger);
  const engine = new Engine({
    policy,
    reload: () => policy,
    tools: {
      has: () => true,
      definitionDigest: digestOf,
      description: () => undefined,
      listTools: () => Promise.resolve([]),
    },
    ledger,
    keys,
    packageVersion: '0.0.0',
    stop: (error) => {
      throw error;
    },
    diagnose: () => {},
    now: () => now,
  });
  return { ledger, engine };
}

type Process = ReturnType<typeof newProcess>;

/** Commits a call, and leaves its answer to the test. */
function send({ engine, ledger }: Process) {
  let answer!: (observation: Observation) => void;
  const answered = new Promise<Observation>((resolve) => (answer = resolve));
  const reply = engine.call({ tool: 'remove', arguments: {} }, () => answered);
  const actionId = ledger.get(
    'SELECT action_id FROM actions ORDER BY rowid DESC LIMIT 1',
  )!['action_id'] as string;
  return {
    actionId,
    answer(observation: Observation): Promise<Reply> {
      answer(observation);
      return reply;
    },
  };
}

const look = ({ engine }: Process) =>
  engine.call({ tool: 'look', arguments: {} }, () => Promise.resolve(success));

const success: Observation = { seen: 'result', result: { content: [] } };
const rejected: Observation = {
  seen: 'error',
  error: { code: -32602, message: 'no' },
};

const after = ({ ledger }: Process, actionId: string) =>
  [...ledger.read()]
    .map(({ body }) => body)
    .filter(
      (body) => body['actionId'] === actionId && body['kind'] !== 'intent',
    );

/** What `resolve` will do, with the reservation that limits will make. */
function resolve(
  { ledger }: Process,
  actionId: string,
  to: 'succeeded' | 'failed',
) {
  ledger.transaction((tx) => {
    tx.append({
      kind: 'resolution',
      mode: 'observe',
      actionId,
      to,
      by: 'os:dana',
    });
    tx.run(
      'UPDATE actions SET resolution = ? WHERE action_id = ?',
      to,
      actionId,
    );
    tx.run(
      `INSERT INTO reservations (action_id, limit_id, scope_tag, amount,
         decimals, committed_at, released) VALUES (?, 'l', 't', '1', 0, 0, ?)`,
      actionId,
      to === 'failed' ? 1 : 0,
    );
  });
}

const released = ({ ledger }: Process) =>
  ledger.get('SELECT released FROM reservations')!['released'];

async function report({ ledger }: Process) {
  const result = await verifyTrail(ledger.read(), {
    publicKey: keys.publicKey,
  });
  if (!result.ok) throw new Error(result.failure.message);
  return result.report;
}

describe('an intent without an outcome', () => {
  it.each<[string, (process: Process) => unknown]>([
    ['the start of a wrapper', (p: Process) => p.engine.start(undefined)],
    ['a read', look],
    ['another call', (p: Process) => void send(p)],
    [
      'the activation of a policy',
      ({ ledger }: Process) => {
        // It takes the time from the machine, which is far from the test's.
        vi.setSystemTime(now);
        activatePolicy(policy, ledger, 'os:dana');
        vi.useRealTimers();
      },
    ],
  ])('is settled by %s, once its deadline has passed', async (_, act) => {
    const dead = newProcess();
    const { actionId } = send(dead);
    const next = newProcess();

    now = DEADLINE;
    await act(next);
    expect(after(next, actionId)).toEqual([]);

    now = DEADLINE + 1;
    await act(next);
    await act(next);
    const settled = after(next, actionId);
    expect(settled).toEqual([
      expect.objectContaining({
        kind: 'outcome',
        outcome: 'unknown',
        detail: 'deadline',
      }),
    ]);
    expect(settled[0]!['settledBy']).not.toBe(dead.engine.writer);
    expect(
      next.ledger.get(
        'SELECT state, detail, settled_at FROM actions WHERE action_id = ?',
        actionId,
      ),
    ).toEqual({ state: 'unknown', detail: 'deadline', settled_at: now });
    expect(await report(next)).toMatchObject({
      settledByDeadline: 1,
      unresolved: [{ actionId }],
      irregular: 0,
    });
  });

  it('does not stand in the way of other calls', async () => {
    send(newProcess());
    now = DEADLINE + 1;
    const next = newProcess();
    expect(await look(next)).toEqual({ result: { content: [] } });
    const other = send(next);
    expect(await other.answer(success)).toEqual({ result: { content: [] } });
    expect(after(next, other.actionId)).toEqual([
      expect.objectContaining({ outcome: 'succeeded' }),
    ]);
  });

  it('is settled by its owner when nobody else has, however late', async () => {
    const owner = newProcess();
    const { actionId, answer } = send(owner);
    now = DEADLINE + 60_000;
    await answer(success);
    expect(after(owner, actionId)).toEqual([
      expect.objectContaining({ kind: 'outcome', outcome: 'succeeded' }),
    ]);
  });
});

describe('an answer after another process settled the call', () => {
  async function late(
    observation: Observation,
    resolution?: 'succeeded' | 'failed',
  ) {
    const owner = newProcess();
    const { actionId, answer } = send(owner);
    now = DEADLINE + 1;
    const other = newProcess();
    other.engine.start(undefined);
    if (resolution) resolve(other, actionId, resolution);
    const reply = await answer(observation);
    const [outcome, ...rest] = after(owner, actionId);
    expect(outcome).toMatchObject({ kind: 'outcome', detail: 'deadline' });
    expect(rest.filter(({ kind }) => kind === 'outcome')).toEqual([]);
    return { owner, reply, rest: resolution ? rest.slice(1) : rest };
  }

  it('resolves it when it is a success', async () => {
    const { owner, reply, rest } = await late(success);
    expect(rest).toEqual([
      expect.objectContaining({
        kind: 'late-answer',
        observed: 'succeeded',
        resultCommitment: expect.any(String) as string,
      }),
      expect.objectContaining({
        kind: 'resolution',
        to: 'succeeded',
        by: 'late-answer',
      }),
    ]);
    expect(reply).toEqual({ result: { content: [] } });
    expect(owner.ledger.get('SELECT state, resolution FROM actions')).toEqual({
      state: 'unknown',
      resolution: 'succeeded',
    });
    expect(await report(owner)).toMatchObject({
      lateAnswers: 1,
      conflicts: 0,
      resolved: 1,
      unresolved: [],
      irregular: 0,
    });
  });

  it.each<[string, Observation, string]>([
    ['failed', rejected, 'rejected'],
    ['unknown', { seen: 'timeout' }, 'timeout'],
  ])('leaves it to a person when it is %s', async (...given) => {
    const [observed, observation, detail] = given;
    const { owner, rest } = await late(observation);
    expect(rest).toEqual([
      expect.objectContaining({ kind: 'late-answer', observed, detail }),
    ]);
    expect((await report(owner)).unresolved).toHaveLength(1);
  });

  it('is a conflict when it was resolved as failed, and counts again', async () => {
    const { owner, rest } = await late(success, 'failed');
    expect(rest).toEqual([
      expect.objectContaining({ kind: 'late-answer', observed: 'succeeded' }),
      expect.objectContaining({
        kind: 'conflict',
        resolution: 'failed',
        observed: 'succeeded',
        reservationRestored: true,
      }),
    ]);
    expect(released(owner)).toBe(0);
    expect((await report(owner)).conflicts).toBe(1);
  });

  it('is a conflict when it was resolved as succeeded and did not run', async () => {
    const { owner, rest } = await late(rejected, 'succeeded');
    expect(rest.at(-1)).toMatchObject({
      kind: 'conflict',
      resolution: 'succeeded',
      observed: 'failed',
      reservationRestored: false,
    });
    expect(released(owner)).toBe(0);
  });

  it.each<[Observation, 'succeeded' | 'failed']>([
    [success, 'succeeded'],
    [rejected, 'failed'],
    [{ seen: 'timeout' }, 'failed'],
    [{ seen: 'timeout' }, 'succeeded'],
  ])('is no conflict when %j meets %s', async (observation, resolution) => {
    const { owner, rest } = await late(observation, resolution);
    expect(rest.map(({ kind }) => kind)).toEqual(['late-answer']);
    expect(released(owner)).toBe(resolution === 'failed' ? 1 : 0);
  });
});
