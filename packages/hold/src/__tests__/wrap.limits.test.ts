import type { Client } from '@modelcontextprotocol/client';
import { expect, it } from 'vitest';
import type { Policy } from '../policy/schema.js';
import { digestOf } from './ledger.helpers.js';
import { calling, COUNTING, textOf, useBenches } from './wrap.helpers.js';

const newBench = useBenches();
type Bench = ReturnType<typeof newBench>;

const limited: Partial<Policy> = {
  mode: 'enforce',
  defaults: { upstreamTimeout: '2s', repeatWindow: 0, holdWait: '1s' },
  approval: { pendingPerIdentity: 50 },
  approvers: { dana: { tokenSha256: digestOf('dana') } },
  tools: {
    volume_list: { effect: 'read', decision: 'allow' },
    volume_delete: { effect: 'change', decision: 'allow', limits: ['deletes'] },
    volume_restore: { effect: 'change', decision: 'allow', recovery: true },
    credit_issue: {
      effect: 'change',
      decision: 'allow',
      limits: ['per-customer', 'credits'],
    },
  },
  limits: {
    deletes: {
      quantity: { count: true },
      scope: { identity: true },
      window: '99d',
      max: '5',
    },
    credits: {
      quantity: { count: true },
      scope: { identity: true },
      window: '99d',
      max: '20',
    },
    'per-customer': {
      quantity: { arg: '/amount', unit: 'EUR', decimals: 2 },
      scope: { arg: '/customer' },
      window: '99d',
      max: '30.00',
    },
  },
};

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

let made = 0;
const credit = (client: Client, customer: string, amount: unknown) =>
  client.callTool(
    calling('credit_issue', { customer, amount, reason: `r${made++}` }),
    { timeout: 8_000 },
  );

/** What each customer got, in cents, by the account of the server. */
function creditsOf(bench: Bench): Map<string, number> {
  const totals = new Map<string, number>();
  for (const { tool, arguments: args } of bench.effects()) {
    if (tool !== 'credit_issue') continue;
    const { customer, amount } = JSON.parse(args) as {
      customer: string;
      amount: string;
    };
    const cents = Math.round(Number(amount) * 100);
    totals.set(customer, (totals.get(customer) ?? 0) + cents);
  }
  return totals;
}

it('lets exactly 5 of 50 calls pass that race through 3 processes', async () => {
  const bench = newBench(limited);
  const clients = await Promise.all(
    [1, 2, 3].map(async () => (await bench.open()).client),
  );
  const replies = await Promise.all(
    Array.from({ length: 50 }, (_, i) =>
      clients[i % 3]!.callTool(calling('volume_delete', { id: String(i) })),
    ),
  );
  expect(bench.effects()).toHaveLength(5);
  const texts = replies.map(textOf);
  expect(texts.filter((text) => text === 'volume_delete done')).toHaveLength(5);
  expect(texts.filter((t) => t.includes('limits.deletes'))).toHaveLength(45);

  // Nothing is stopped that has no limit.
  const [client] = clients;
  await client!.callTool(calling('volume_list', {}));
  await client!.callTool(calling('volume_restore', { id: '1' }));
  expect(bench.effects()).toHaveLength(6);
  await bench.verify();
});

it('goes on with a total after a restart, and tells the operator', async () => {
  const bench = newBench(limited);
  const first = await bench.open();
  await credit(first.client, 'a', '29.99');
  first.child.stdin!.end();
  await first.exited;

  const { client, stderr } = await bench.open();
  const reply = textOf(await credit(client, 'a', '0.02'));
  expect(reply).toContain('(rule limits.per-customer). It has not run.');
  expect(reply).not.toMatch(/mcpose-hold|policy\.json|resolve/);
  expect(stderr()).toContain('leaves the window at');
  expect(textOf(await credit(client, 'a', '0.01'))).toBe('credit_issue done');
  expect(creditsOf(bench)).toEqual(new Map([['a', 3_000]]));
});

it('never passes a limit while everything happens at once', async () => {
  const bench = newBench(limited);
  bench.setClock(0);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(Math.random() * list.length)]!;
  const day = 86_400_000;
  let over = false;

  /** A wrapper with some fault, its clients, and another one when it ends. */
  const drive = async (): Promise<void> => {
    while (!over) {
      const fault = pick([
        'wrong-clock',
        'wrong-clock',
        'wrong-clock',
        'die-before-send',
        'die-after-answer',
        'pause-after-commit',
      ] as const);
      const wrapper = bench.start(COUNTING, fault);
      const { child, exited } = wrapper;
      const doom = setTimeout(
        () => child.kill('SIGKILL'),
        500 + Math.random() * 3_000,
      );
      const waking = setInterval(() => child.kill('SIGCONT'), 700);
      let gone = false;
      void exited.then(() => (gone = true));
      const use = async () => {
        const client = await bench.connect(wrapper);
        const loop = async () => {
          while (!gone && !over) {
            const cents = 1 + Math.floor(Math.random() * 1_500);
            const amount = (cents / 100).toFixed(2);
            const reply = await credit(client, pick(['a', 'b', 'c']), amount);
            // A refused call is quick, and thousands of them prove no more.
            if (reply.isError) await pause(20);
          }
        };
        await Promise.all([loop(), loop(), loop()]);
      };
      // A client of a wrapper that was killed gets an error or no answer.
      await Promise.race([use().catch(() => {}), exited]);
      clearTimeout(doom);
      clearInterval(waking);
      child.kill('SIGKILL');
      await exited;
    }
  };
  const drivers = [1, 2, 3, 4].map(drive);

  // Another policy with short windows, which removes what it no longer needs.
  const other: Partial<Policy> = {
    ...limited,
    tools: {
      volume_delete: {
        effect: 'change',
        decision: 'allow',
        limits: ['deletes'],
      },
    },
    limits: {
      deletes: {
        quantity: { count: true },
        scope: { identity: true },
        window: '1s',
        max: '5',
      },
    },
  };
  const sawEnough = () =>
    bench.effects().length > 3 &&
    bench
      .records('refusal')
      .some(({ ruleId }) => ruleId === 'limits.per-customer');
  // At least 10 seconds, and on a slow machine until some calls were sent and
  // a limit was reached.
  const start = performance.now();
  for (let i = 0; ; i++) {
    const ms = performance.now() - start;
    if (ms > 40_000 || (ms > 10_000 && i % 10 === 0 && sawEnough())) break;
    bench.setClock(pick([0, 0, -30, -1, 1, 40]) * day);
    bench.setFaults(
      pick([
        {},
        {},
        { credit_issue: 'act-then-error' },
        { credit_issue: 'act-then-drop' },
        { credit_issue: 'act-then-hang' },
        { credit_issue: 'reject-before-act' },
        { credit_issue: 'slow 300' },
      ] as const),
    );
    // Without a person, the first unknown outcome would stop everything.
    for (const holdId of bench.pendingHolds()) bench.answer(holdId);
    if (i % 3 === 0) bench.resolveAll();
    if (i % 7 === 6) {
      bench.activate(other);
      const { client, child } = await bench.open();
      await client.callTool(calling('volume_delete', { id: String(i) }));
      child.kill('SIGKILL');
      bench.activate({ ...limited, note: String(i) });
    }
    await pause(150);
  }
  over = true;
  await Promise.all(drivers);

  const credits = creditsOf(bench);
  for (const cents of credits.values()) {
    expect(cents).toBeLessThanOrEqual(3_000);
  }
  const effects = bench.effects().filter((e) => e.tool === 'credit_issue');
  expect(effects.length).toBeLessThanOrEqual(20);
  // It was busy enough to be stopped by a limit, and not by something else.
  expect(sawEnough()).toBe(true);
  expect(effects.length).toBeGreaterThan(3);
  await bench.verify();
}, 90_000);
