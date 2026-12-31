import { describe, expect, it } from 'vitest';
import { openUnknowns, resolveUnknown } from '../engine/resolve.js';
import type { Observation, Reply } from '../engine/engine.js';
import type { Policy } from '../policy/schema.js';
import {
  done,
  HOUR,
  isDone,
  MINUTE,
  T0,
  textOf,
  timeout,
  useSetup,
} from './engine.helpers.js';

const policy: Policy = {
  version: 1,
  mode: 'enforce',
  identity: 'ops-agent',
  upstream: 'infra',
  defaults: { upstreamTimeout: '30s', repeatWindow: 0 },
  tools: {
    pay: { effect: 'change', decision: 'allow', limits: ['spend'] },
    undo: { effect: 'change', decision: 'allow', recovery: true },
  },
  limits: {
    spend: {
      quantity: { arg: '/amount', unit: 'EUR', decimals: 2 },
      scope: { identity: true },
      window: '24h',
      max: '1.00',
    },
  },
};
const setup = useSetup(policy);

const pay = (seen?: Observation, amount = '1.00') =>
  setup().call('pay', { amount }, seen);
const newestAction = () =>
  setup().ledger.get(
    'SELECT action_id FROM actions ORDER BY rowid DESC LIMIT 1',
  )!['action_id'] as string;
const resolve = (
  to: 'succeeded' | 'failed',
  actionId = newestAction(),
  note = 'MARK',
) =>
  resolveUnknown(
    setup().ledger,
    { actionId, to, note, by: 'os:dana' },
    { settleAfterMs: 5 * MINUTE, now: setup().now },
  );
const list = () => openUnknowns(setup().ledger, setup().now);
const isLimited = (reply: Reply) => textOf(reply).includes('limits.spend');

describe('an unknown outcome', () => {
  it('that is resolved as succeeded keeps its reservation', async () => {
    await pay(timeout);
    const actionId = newestAction();
    expect(resolve('succeeded')).toEqual({ recorded: true });
    expect(setup().bodies('resolution')).toEqual([
      expect.objectContaining({
        mode: 'enforce',
        actionId,
        to: 'succeeded',
        by: 'os:dana',
        noteCommitment: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      }),
    ]);
    expect(list()).toEqual([]);
    expect(isLimited(await pay())).toBe(true);
  });

  it('that is resolved as failed gives its reservation back', async () => {
    await pay(timeout);
    setup().now += 5 * MINUTE;
    expect(resolve('failed')).toEqual({ recorded: true });
    expect(list()).toEqual([]);
    expect(isDone(await pay())).toBe(true);
    expect(isLimited(await pay())).toBe(true);
  });

  it('gives back only what the call itself had reserved', async () => {
    await pay(done, '0.40');
    await pay(timeout, '0.60');
    setup().now += 5 * MINUTE;
    resolve('failed');
    expect(isLimited(await pay(done, '0.61'))).toBe(true);
    expect(isDone(await pay(done, '0.60'))).toBe(true);
  });

  it('is not failed before the request can no longer wait', async () => {
    await pay(timeout);
    const before = [...setup().ledger.read()].length;
    for (const now of [T0, T0 + 5 * MINUTE - 1, T0 - HOUR]) {
      setup().now = now;
      expect(resolve('failed')).toEqual({
        refused: expect.stringContaining(
          'before 2027-01-18T10:05:00.000Z',
        ) as string,
      });
    }
    expect([...setup().ledger.read()]).toHaveLength(before);
    expect(isLimited(await pay())).toBe(true);
    // Nobody has to wait to say that it took effect.
    setup().now = T0;
    expect(resolve('succeeded', list()[0]!.actionId)).toEqual({
      recorded: true,
    });
  });

  it('is told to the operator with the way to clear it', async () => {
    const reply = textOf(await pay(timeout));
    const actionId = newestAction();
    expect(reply).toContain('a person needs to check');
    expect(reply).not.toContain('mcpose-hold');
    expect(setup().diagnose).toHaveBeenLastCalledWith(
      expect.stringContaining(`mcpose-hold resolve ${actionId}`),
    );
    const refused = textOf(await pay());
    expect(refused).not.toMatch(/mcpose-hold|resolve/);
    expect(setup().diagnose).toHaveBeenLastCalledWith(
      expect.stringMatching(/unknown outcome among them: 1\..*resolve --list$/),
    );
  });
});

describe('what cannot be resolved', () => {
  it.each<[string, () => unknown, string]>([
    ['a call that is not there', () => {}, 'no such action'],
    ['a call that succeeded', () => pay(), 'is succeeded'],
    ['a call that never ran', () => pay({ seen: 'too-late' }), 'is not-sent'],
    [
      'a call that is still sent',
      () => {
        const never = new Promise<Observation>(() => {});
        void setup()
          .newEngine()
          .call({ tool: 'undo', arguments: {} }, () => never);
      },
      'has no outcome yet',
    ],
    [
      'a call that is resolved already',
      async () => {
        await pay(timeout);
        resolve('succeeded');
      },
      'was resolved as succeeded already',
    ],
  ])('is %s', async (_, act, why) => {
    await act();
    const actionId = setup().ledger.get('SELECT action_id FROM actions');
    const before = [...setup().ledger.read()].length;
    for (const to of ['succeeded', 'failed'] as const) {
      const id = (actionId?.['action_id'] ?? 'a-0') as string;
      expect(resolve(to, id, 'other')).toEqual({
        refused: expect.stringContaining(why) as string,
      });
    }
    expect([...setup().ledger.read()]).toHaveLength(before);
  });
});

it('counts a call again whose answer comes after it was resolved as failed', async () => {
  let answer!: (observation: Observation) => void;
  const answered = new Promise<Observation>((r) => (answer = r));
  const owner = setup()
    .newEngine()
    .call({ tool: 'pay', arguments: { amount: '1.00' } }, () => answered);
  setup().now += MINUTE;
  // Its owner is paused, and somebody else looks.
  expect(list()).toEqual([
    {
      actionId: newestAction(),
      tool: 'pay',
      identity: 'local/ops-agent',
      since: T0 + MINUTE,
      detail: 'deadline',
    },
  ]);
  setup().now += 5 * MINUTE;
  expect(resolve('failed')).toEqual({ recorded: true });
  answer(done);
  await owner;
  expect(setup().bodies('conflict')).toEqual([
    expect.objectContaining({ reservationRestored: true }),
  ]);
  expect(isLimited(await pay())).toBe(true);
});

it('keeps the note out of the trail', async () => {
  await pay(timeout);
  resolve('succeeded');
  expect(JSON.stringify([...setup().ledger.read()])).not.toContain('MARK');
  expect(
    setup().ledger.get("SELECT body FROM payloads WHERE part = 'note'"),
  ).toEqual({ body: '"MARK"' });
});
