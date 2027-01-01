import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Observation, Reply } from '../engine/engine.js';
import { openUnknowns, resolveUnknown } from '../engine/resolve.js';
import type { Policy } from '../policy/schema.js';
import {
  done,
  failed,
  holdIn,
  HOUR,
  isDone,
  MINUTE,
  rejected,
  T0,
  textOf,
  timeout,
  useSetup,
} from './engine.helpers.js';
import { digestOf } from './ledger.helpers.js';

const change = { effect: 'change', decision: 'allow' } as const;
const perIdentity = { identity: true } as const;
const euro = { arg: '/amount', unit: 'EUR', decimals: 2 };
const limits = {
  spend: { quantity: euro, scope: perIdentity, window: '24h', max: '1.00' },
  'per-customer': {
    quantity: euro,
    scope: { arg: '/customer' },
    window: '24h',
    max: '1.00',
  },
  asking: {
    quantity: euro,
    scope: perIdentity,
    window: '24h',
    max: '1.00',
    askAbove: '0.50',
  },
  few: {
    quantity: { count: true as const },
    scope: perIdentity,
    window: '1h',
    max: '3',
  },
} satisfies Policy['limits'];
const policy: Policy = {
  version: 1,
  mode: 'enforce',
  identity: 'ops-agent',
  upstream: 'infra',
  defaults: { holdWait: '0s', repeatWindow: 0 },
  tools: {
    pay: { ...change, limits: ['spend'] },
    credit: { ...change, limits: ['per-customer'] },
    grant: { ...change, limits: ['asking'] },
    note: { ...change, limits: ['few'] },
    both: { ...change, limits: ['spend', 'few'] },
    signed: { ...change, decision: 'ask', limits: ['spend'] },
    closed: { ...change, decision: 'deny', limits: ['asking'] },
    look: { effect: 'read', decision: 'allow' },
    undo: { ...change, recovery: true },
  },
  limits,
  approvers: { dana: { tokenSha256: digestOf('dana') } },
};
/** The same policy with another limit on spending. */
const spending = (next: Partial<(typeof limits)['spend']>): Policy => ({
  ...policy,
  limits: { ...limits, spend: { ...limits.spend, ...next } },
});

const setup = useSetup(policy);
const pay = (amount: unknown, seen?: Observation, tool = 'pay') =>
  setup().call(tool, { amount }, seen);
const refusalOf = (reply: Reply) =>
  /\(rule limits\.([^)]*)\)/.exec(textOf(reply))?.[1];
const reservations = () =>
  setup().ledger.all(
    'SELECT limit_id, amount, released FROM reservations ORDER BY rowid',
  );

describe('a total', () => {
  it('is exact, and is reached and not passed', async () => {
    for (let i = 0; i < 10; i++) {
      expect(isDone(await pay(i % 2 ? '0.10' : 0.1))).toBe(true);
    }
    expect(refusalOf(await pay('0.01'))).toBe('spend');
    expect(setup().bodies('intent')).toHaveLength(10);
    expect(setup().bodies('intent')[0]).toMatchObject({
      limitIds: ['spend'],
      decision: 'allow',
      ruleId: 'tools.pay',
    });
    expect(setup().bodies('refusal')).toEqual([
      expect.objectContaining({
        ruleId: 'limits.spend',
        reason: 'limit',
        tool: 'pay',
      }),
    ]);
    // Nothing is left, and nothing is asked for.
    expect(isDone(await pay('0.00'))).toBe(true);
  });

  it('tells the client that the call has not run, and the operator more', async () => {
    await pay('1.00');
    expect(await pay('0.50')).toEqual({
      result: {
        content: [
          {
            type: 'text',
            text: 'This call was refused by a limit (rule limits.spend). It has not run. Capacity returns as earlier calls leave the window.',
          },
        ],
        isError: true,
      },
    });
    const actionId = setup().bodies('refusal')[0]!['actionId'] as string;
    expect(setup().diagnose.mock.calls).toEqual([
      [
        `a call to "pay" (action ${actionId}) was refused by "limits.spend": the limit of 1.00 EUR in 24h has no room for it. The oldest call that counts leaves the window at 2027-01-19T10:00:00.000Z`,
      ],
    ]);
  });

  it('does not promise room to a call that is too large alone', async () => {
    const reply = textOf(await pay('1.01'));
    expect(reply).toContain('(rule limits.spend). It has not run.');
    expect(reply).toContain('waiting does not help');
    expect(reply).not.toContain('Capacity returns');
    expect(setup().bodies('refusal')).toEqual([
      expect.objectContaining({ ruleId: 'limits.spend', reason: 'limit' }),
    ]);
  });

  it('is one for all processes and all tools that share the limit', async () => {
    await pay('0.80');
    const other = setup().newEngine({ ledger: setup().connect() });
    const reply = await other.call(
      { tool: 'both', arguments: { amount: '0.30' } },
      setup().send,
    );
    expect(refusalOf(reply)).toBe('spend');
    // Neither limit counts a call that the other one refuses.
    expect(reservations()).toHaveLength(1);
    expect(isDone(await pay('0.20', done, 'both'))).toBe(true);
    expect(setup().bodies('intent').at(-1)).toMatchObject({
      limitIds: ['few', 'spend'],
    });
  });

  it('counts calls when the limit says so', async () => {
    for (let i = 0; i < 3; i++) {
      expect(isDone(await setup().call('note', { i }))).toBe(true);
    }
    expect(refusalOf(await setup().call('note', undefined))).toBe('few');
  });

  it('is what ran, for any order of calls and outcomes', async () => {
    const outcomes = [done, timeout, rejected];
    let round = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(fc.nat(60), fc.nat(2)), { maxLength: 12 }),
        async (calls) => {
          const customer = `c${round++}`;
          let ran = 0;
          for (const [cents, outcome] of calls) {
            const amount = `0.${String(cents).padStart(2, '0')}`;
            const seen = outcomes[outcome]!;
            setup().send.mockClear();
            await setup().call('credit', { customer, amount }, seen);
            // There is room exactly when the sum says so.
            const fits = ran + cents <= 100;
            expect(setup().send).toHaveBeenCalledTimes(fits ? 1 : 0);
            if (fits && seen !== rejected) ran += cents;
            // Otherwise the next call would need approval.
            for (const { actionId } of openUnknowns(setup().ledger, T0)) {
              resolveUnknown(
                setup().ledger,
                { actionId, to: 'succeeded', note: 'x', by: 'os:dana' },
                { settleAfterMs: 0, now: T0 },
              );
            }
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe('an amount that cannot be counted', () => {
  it.each<[string, object]>([
    ['is missing', {}],
    ['is negative', { amount: '-0.50' }],
    ['has too many decimals', { amount: '0.001' }],
    ['is above the safe range', { amount: 2 ** 53 }],
    ['is written with an exponent', { amount: '1e-1' }],
    ['is not in its plain form', { amount: '00.10' }],
    ['is in a list', { amount: ['0.10'] }],
    ['has more digits than any amount', { amount: '1'.repeat(101) }],
  ])('because it %s is refused and not sent', async (_, args) => {
    const reply = textOf(await setup().call('pay', args));
    expect(reply).toContain('(rule limits.spend). It has not run.');
    expect(reply).toContain('/amount');
    expect(reply).not.toMatch(/Capacity returns|waiting/);
    expect(setup().send).not.toHaveBeenCalled();
    expect(setup().bodies('refusal')).toEqual([
      expect.objectContaining({ ruleId: 'limits.spend', reason: 'malformed' }),
    ]);
    expect(reservations()).toEqual([]);
  });

  it('is what is sent, whatever anyone says later', async () => {
    const given = { amount: '1.00' };
    const reply = setup()
      .newEngine()
      .call({ tool: 'pay', arguments: given }, (options) => {
        expect(options.arguments).toEqual({ amount: '1.00' });
        const structuredContent = { amount: '0.00' };
        const result = { content: [], structuredContent, _meta: { amount: 0 } };
        return Promise.resolve({ seen: 'result', result });
      });
    given.amount = '0.01';
    await reply;
    expect(refusalOf(await pay('0.01'))).toBe('spend');
  });
});

describe('the scope of a limit', () => {
  const credit = (customer: unknown, amount = '1.00') =>
    setup().call('credit', { customer, amount });

  it('keeps one total per value of its argument', async () => {
    expect(isDone(await credit('a'))).toBe(true);
    expect(isDone(await credit('b'))).toBe(true);
    expect(refusalOf(await credit('a', '0.01'))).toBe('per-customer');
  });

  it('takes a number and its digits for the same value', async () => {
    await credit(42);
    expect(refusalOf(await credit('42'))).toBe('per-customer');
  });

  it.each([
    ['is missing', undefined],
    ['is null', null],
    ['is a list', ['a']],
    ['is an object', { id: 'a' }],
    ['is a flag', true],
  ])('refuses a call whose value %s', async (_, customer) => {
    const reply = textOf(await credit(customer));
    expect(reply).toContain('/customer');
    expect(reply).toContain('has not run');
    expect(setup().send).not.toHaveBeenCalled();
  });

  it('is in no table except in the stored arguments', async () => {
    await credit('MARK-1');
    await credit('MARK-1');
    const { ledger } = setup();
    const table = (name: string) =>
      JSON.stringify(ledger.all(`SELECT * FROM ${name}`));
    expect(table('payloads')).toContain('MARK-1');
    for (const name of ['meta', 'records', 'actions', 'holds', 'reservations'])
      expect(table(name)).not.toContain('MARK-1');
    expect(ledger.get('SELECT scope_tag FROM reservations')).toEqual({
      scope_tag: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
    });
    expect(setup().diagnose.mock.calls.join()).not.toContain('MARK-1');
  });
});

describe('a reservation', () => {
  it.each<[string, Observation, boolean]>([
    ['kept when the call succeeded', done, false],
    ['kept when the outcome is unknown', timeout, false],
    ['kept when the call ended in an error', failed, false],
    ['released when the server refused the call', rejected, true],
    ['released when it was not written', { seen: 'not-written' }, true],
    ['released when it was too late', { seen: 'too-late' }, true],
  ])('is %s', async (_, seen, released) => {
    await pay('1.00', seen);
    expect(reservations()).toEqual([
      expect.objectContaining({ released: released ? 1 : 0 }),
    ]);
    expect(isDone(await pay('1.00'))).toBe(released);
  });

  it('is there before the call is sent', async () => {
    const reply = await setup()
      .newEngine()
      .call({ tool: 'pay', arguments: { amount: '1.00' } }, async () => {
        expect(refusalOf(await pay('0.01'))).toBe('spend');
        return done;
      });
    expect(isDone(reply)).toBe(true);
  });

  it('is kept by a call whose wrapper died', async () => {
    const never = new Promise<Observation>(() => {});
    void setup()
      .newEngine()
      .call({ tool: 'pay', arguments: { amount: '1.00' } }, () => never);
    setup().now += HOUR;
    expect(refusalOf(await pay('1.00'))).toBe('spend');
    expect(setup().bodies('outcome')).toEqual([
      expect.objectContaining({ outcome: 'unknown', detail: 'deadline' }),
    ]);
  });

  it('is not made for a call that low space kept from being sent', async () => {
    const ledger = setup().connect(Number.MAX_SAFE_INTEGER);
    const reply = await setup()
      .newEngine({ ledger })
      .call({ tool: 'pay', arguments: { amount: '1.00' } }, setup().send);
    expect(textOf(reply)).toContain('builtin.low-space');
    expect(reservations()).toEqual([]);
  });
});

describe('the window', () => {
  it('slides, and gives back what is older', async () => {
    await pay('0.60');
    setup().now += HOUR;
    await pay('0.40');
    setup().now = T0 + 24 * HOUR - 1;
    expect(refusalOf(await pay('0.01'))).toBe('spend');
    setup().now = T0 + 24 * HOUR;
    expect(refusalOf(await pay('0.61'))).toBe('spend');
    expect(isDone(await pay('0.60'))).toBe(true);
    setup().now = T0 + 25 * HOUR;
    expect(isDone(await pay('0.40'))).toBe(true);
  });

  it('does not end early when the clock was behind for a time', async () => {
    await pay('0.50');
    setup().now = T0 - 5 * HOUR;
    await pay('0.50');
    expect(refusalOf(await pay('0.01'))).toBe('spend');
    // The clock is right again, and 19 hours have passed since at most.
    setup().now = T0 + 24 * HOUR - 1;
    expect(refusalOf(await pay('0.01'))).toBe('spend');
    setup().now = T0 + 24 * HOUR;
    expect(isDone(await pay('1.00'))).toBe(true);
  });

  it('still holds what it held after the clock was ahead for a moment', async () => {
    await pay('0.90');
    setup().now = T0 + 1_000 * HOUR;
    // That is what a clock that is ahead does.
    expect(isDone(await pay('0.05'))).toBe(true);
    setup().now = T0 + MINUTE;
    expect(refusalOf(await pay('0.06'))).toBe('spend');
    expect(isDone(await pay('0.05'))).toBe(true);
  });

  it('ends for a call, and its row goes with it', async () => {
    await pay('0.10');
    await pay('0.11');
    setup().now += 24 * HOUR;
    await pay('0.12');
    await pay('0.13');
    expect(reservations().map(({ amount }) => amount)).toEqual(['12', '13']);
  });
});

describe('another policy', () => {
  it('goes on with the same total', async () => {
    await pay('0.90');
    setup().activate(spending({ max: '1.50' }));
    expect(refusalOf(await pay('0.61'))).toBe('spend');
    expect(isDone(await pay('0.60'))).toBe(true);
    setup().activate(policy);
    expect(refusalOf(await pay('0.00'))).toBe('spend');
  });

  it('may have more or fewer decimals', async () => {
    await pay('0.55');
    setup().activate(spending({ quantity: { ...euro, decimals: 4 } }));
    expect(refusalOf(await pay('0.4501'))).toBe('spend');
    expect(isDone(await pay('0.4499'))).toBe(true);
    const quantity = { ...euro, decimals: 0 };
    setup().activate(spending({ quantity, max: '2' }));
    expect(isDone(await pay('1'))).toBe(true);
    expect(refusalOf(await pay('1'))).toBe('spend');
  });

  it('with shorter windows does not make the ledger forget', async () => {
    await pay('1.00');
    setup().activate({
      ...policy,
      tools: { note: { ...change, limits: ['few'] } },
      limits: { few: limits.few },
    });
    for (let i = 0; i < 3; i++) {
      setup().now += 2 * HOUR;
      expect(isDone(await setup().call('note', { i }))).toBe(true);
    }
    setup().activate(policy);
    expect(refusalOf(await pay('0.01'))).toBe('spend');
  });
});

describe('a call that needs approval', () => {
  const grant = (amount: string) => pay(amount, done, 'grant');
  const sign = (amount: string) => pay(amount, done, 'signed');
  const holds = () => setup().ledger.all('SELECT state FROM holds');

  it('is one that would pass askAbove', async () => {
    expect(isDone(await grant('0.50'))).toBe(true);
    const held = await grant('0.10');
    expect(textOf(held)).toContain('is held for approval');
    expect(setup().bodies('hold')).toEqual([
      expect.objectContaining({
        ruleId: 'limits.asking',
        reason: 'the running total would pass the askAbove of limit asking',
      }),
    ]);
    expect(reservations()).toHaveLength(1);
    setup().approve(holdIn(held));
    expect(isDone(await grant('0.10'))).toBe(true);
    expect(setup().bodies('intent').at(-1)).toMatchObject({
      decision: 'ask',
      ruleId: 'limits.asking',
      holdId: holdIn(held),
    });
    // The approval sent one call, and the next one is asked about again.
    expect(textOf(await grant('0.10'))).toContain('is held');
  });

  it('is not made of one that the policy denies', async () => {
    const reply = await pay('0.60', done, 'closed');
    expect(textOf(reply)).toContain('refused by policy (rule tools.closed)');
    expect(holds()).toEqual([]);
  });

  it('keeps its approval when a limit refuses it', async () => {
    const holdId = holdIn(await sign('0.50'));
    setup().approve(holdId);
    setup().now -= 24 * HOUR - 5 * MINUTE;
    await pay('0.60');
    setup().now = T0;
    expect(refusalOf(await sign('0.50'))).toBe('spend');
    expect(setup().bodies('refusal')).toEqual([
      expect.objectContaining({ holdId, ruleId: 'limits.spend' }),
    ]);
    expect(holds()).toEqual([{ state: 'approved' }]);
    // There is room again before the approval expires.
    setup().now += 5 * MINUTE;
    expect(isDone(await sign('0.50'))).toBe(true);
    expect(setup().bodies('intent').at(-1)).toMatchObject({ holdId });
    expect(holds()).toEqual([{ state: 'consumed' }]);
  });

  it('loses its approval when that expires before there is room', async () => {
    setup().approve(holdIn(await sign('0.50')));
    await pay('0.60');
    setup().now += 15 * MINUTE;
    expect(refusalOf(await sign('0.50'))).toBe('spend');
    expect(holds()).toEqual([{ state: 'expired' }]);
  });

  it('is not asked about when no answer could let it pass', async () => {
    await pay('0.60');
    expect(refusalOf(await sign('0.50'))).toBe('spend');
    expect(holds()).toEqual([]);
  });

  describe('until the total has fallen', () => {
    /** Holds a call, and then lets the call that it exceeds with leave. */
    const slide = async (approve: boolean) => {
      await grant('0.50');
      setup().now += 24 * HOUR - MINUTE;
      const holdId = holdIn(await grant('0.10'));
      if (approve) setup().approve(holdId);
      setup().now += 2 * MINUTE;
      return holdId;
    };

    it('is sent without an answer, and the open hold ends', async () => {
      const holdId = await slide(false);
      expect(textOf(await grant('0.10'))).toBe('done');
      expect(setup().bodies('void')).toEqual([
        expect.objectContaining({ holdId, cause: 'not-needed' }),
      ]);
      expect(setup().bodies('intent').at(-1)).toMatchObject({
        decision: 'allow',
      });
    });

    it('uses up the approval that it has', async () => {
      const holdId = await slide(true);
      expect(isDone(await grant('0.10'))).toBe(true);
      expect(holds()).toEqual([{ state: 'consumed' }]);
      expect(setup().bodies('intent').at(-1)).toMatchObject({
        decision: 'ask',
        ruleId: 'limits.asking',
        holdId,
      });
    });
  });
});

it('leaves reads and recovery alone when every limit is used up', async () => {
  await pay('1.00');
  for (const tool of ['look', 'undo']) {
    expect(isDone(await setup().call(tool, {}))).toBe(true);
  }
});

it('counts and refuses nothing in observe mode, and says what it would do', async () => {
  setup().activate({ ...policy, mode: 'observe' });
  for (const [tool, amount] of [
    ['pay', '0.90'],
    ['pay', '0.20'],
    ['pay', '-1'],
    ['grant', '0.60'],
  ] as const) {
    expect(isDone(await pay(amount, done, tool))).toBe(true);
  }
  expect(setup().bodies('refusal', 'hold')).toEqual([]);
  expect(
    setup()
      .bodies('intent')
      .map(({ decision, ruleId, limitIds }) => [decision, ruleId, limitIds]),
  ).toEqual([
    ['allow', 'tools.pay', ['spend']],
    ['deny', 'limits.spend', ['spend']],
    ['deny', 'limits.spend', undefined],
    ['ask', 'limits.asking', ['asking']],
  ]);
  expect(setup().diagnose).not.toHaveBeenCalled();
  // What was sent then counts from the first enforced call on.
  setup().activate(policy);
  expect(refusalOf(await pay('0.01'))).toBe('spend');
});
