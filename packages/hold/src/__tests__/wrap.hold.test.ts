import type { Client, Progress } from '@modelcontextprotocol/client';
import { describe, expect, it, vi } from 'vitest';
import { activatePolicy } from '../policy/activate.js';
import { parsePolicy } from '../policy/load.js';
import type { Policy } from '../policy/schema.js';
import { digestOf } from './ledger.helpers.js';
import { calling, SCRIPTED, textOf, useBenches } from './wrap.helpers.js';

const newBench = useBenches();
type Bench = ReturnType<typeof newBench>;

const asking = (holdWait: string): Partial<Policy> => ({
  mode: 'enforce',
  defaults: { holdWait },
  tools: {
    volume_list: { effect: 'read', decision: 'allow' },
    volume_delete: { effect: 'change', decision: 'ask' },
    change: { effect: 'change', decision: 'ask' },
  },
  approvers: { dana: { tokenSha256: digestOf('dana') } },
});

const remove = (client: Client, id = 'a', timeout = 30_000) =>
  client.callTool(calling('volume_delete', { id }), { timeout });
const pending = (bench: Bench): Promise<string> =>
  vi.waitFor(
    () => {
      const hold = bench.withLedger((ledger) =>
        ledger.get("SELECT hold_id FROM holds WHERE state = 'pending'"),
      );
      expect(hold).toBeDefined();
      return hold!['hold_id'] as string;
    },
    { timeout: 10_000, interval: 50 },
  );
const approve = async (bench: Bench) =>
  expect(bench.answer(await pending(bench))).toEqual({ recorded: true });

it('sends a held call when it is approved during the wait', async () => {
  const bench = newBench(asking('20s'));
  const { client } = await bench.open();
  const reply = remove(client);
  await pending(bench);
  // A read does not wait for it.
  await client.callTool(calling('volume_list', {}));
  expect(bench.effects()).toEqual([]);
  await approve(bench);
  const result = await reply;
  expect(result.isError).toBeFalsy();
  expect(textOf(result)).toBe('volume_delete done');
  expect(bench.effects()).toHaveLength(1);
  expect(await bench.verify()).toMatchObject({
    calls: { changing: 1 },
    holds: { opened: 1, approved: { 'separate-principal': 1 }, pending: 0 },
    openIntents: [],
  });
});

it('says after the wait that the call is held, and sends nothing', async () => {
  const bench = newBench(asking('1s'));
  const { client } = await bench.open();
  const started = performance.now();
  const reply = await remove(client);
  expect(performance.now() - started).toBeGreaterThanOrEqual(990);
  const holdId = await pending(bench);
  expect(textOf(reply)).toContain(`has not run (hold ${holdId})`);
  expect(reply._meta).toMatchObject({
    'mcpose/hold': { status: 'pending', holdId },
  });
  expect(JSON.stringify(reply)).not.toContain('mcpose-hold');

  // Nobody waits when the approval comes, so nothing is sent for it.
  await approve(bench);
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(bench.effects()).toEqual([]);

  const second = await remove(client);
  expect(textOf(second)).toContain(`This call joined hold ${holdId}`);
  expect(bench.effects()).toHaveLength(1);
  expect(textOf(await remove(client))).toContain('is held');
  expect(await pending(bench)).not.toBe(holdId);
  expect(bench.effects()).toHaveLength(1);
});

describe('a held client that', () => {
  it.each<[string, (bench: Bench) => Promise<unknown>]>([
    [
      'gives up',
      async (bench) => {
        const { client } = await bench.open();
        await expect(remove(client, 'a', 500)).rejects.toMatchObject({
          code: 'REQUEST_TIMEOUT',
        });
      },
    ],
    [
      'closes the connection',
      async (bench) => {
        const { client, child, exited } = await bench.open();
        remove(client).catch(() => {});
        await pending(bench);
        child.stdin!.end();
        expect(await exited).toBe(0);
      },
    ],
    [
      'stops the wrapper',
      async (bench) => {
        const { client, child, exited } = await bench.open();
        const reply = remove(client);
        await pending(bench);
        child.kill('SIGTERM');
        expect(textOf(await reply)).toContain('is held');
        expect(await exited).toBe(0);
      },
    ],
  ])('%s leaves the hold for the next one', async (_, leave) => {
    const bench = newBench(asking('20s'));
    await leave(bench);
    await approve(bench);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(bench.effects()).toEqual([]);
    const { client } = await bench.open();
    expect(textOf(await remove(client))).toContain('volume_delete done');
    expect(bench.effects()).toHaveLength(1);
    expect(bench.records('hold')).toHaveLength(1);
  });
});

it('tells a client that asked for progress that its call is held', async () => {
  const bench = newBench(asking('30s'));
  const { client } = await bench.open(SCRIPTED);
  const seen: Progress[] = [];
  const reply = client.callTool(calling('change', { progress: 2 }), {
    onprogress: (progress) => void seen.push(progress),
  });
  await vi.waitFor(() => expect(seen).toHaveLength(1), 15_000);
  await approve(bench);
  await reply;
  // It never falls, although the server starts to count from 1.
  expect(seen).toEqual([
    { progress: 0, message: 'Held for approval.' },
    { progress: 2, message: 'step 1' },
    { progress: 3, message: 'step 2' },
  ]);
});

it('lists the tools again before an approval is used', async () => {
  const bench = newBench(asking('1s'));
  const { client } = await bench.open();
  await remove(client);
  await approve(bench);
  bench.setFaults({ volume_delete: 'change-definition' });
  const reply = await remove(client);
  expect(textOf(reply)).toContain('is held');
  expect(bench.effects()).toEqual([]);
  expect(bench.records('void')).toEqual([
    expect.objectContaining({ cause: 'definition-changed' }),
  ]);
});

it('does not use an approval for a name that now belongs to two tools', async () => {
  const policy = asking('0s');
  const lookup = { effect: 'read', decision: 'allow' } as const;
  const bench = newBench({ ...policy, tools: { ...policy.tools, lookup } });
  const { client } = await bench.open(SCRIPTED);
  await client.callTool(calling('change', {}));
  await approve(bench);
  const add = { name: 'change', quietly: true };
  await client.callTool(calling('lookup', { add }));
  const reply = await client.callTool(calling('change', {}));
  expect(textOf(reply)).toContain('(rule builtin.unknown-tool)');
  expect(bench.records('intent')).toEqual([]);
  const called = bench
    .log()
    .filter(({ message }) => message.method === 'tools/call')
    .map(({ message }) => message.params!['name']);
  expect(called).toEqual(['lookup']);
});

it('uses one approval once, whoever is quicker', async () => {
  const bench = newBench(asking('0s'));
  const clients = await Promise.all(
    Array.from({ length: 3 }, async () => (await bench.open()).client),
  );
  for (let round = 1; round <= 8; round++) {
    await remove(clients[0]!);
    await approve(bench);
    const replies = await Promise.all(
      [...clients, ...clients].map((client) => remove(client)),
    );
    const sent = replies.filter((r) => textOf(r).startsWith('volume_delete'));
    expect(sent).toHaveLength(1);
    expect(bench.effects()).toHaveLength(round);
    // A slower one can have opened the next hold already.
    bench.withLedger((ledger) => {
      for (const row of ledger.all(
        "SELECT hold_id FROM holds WHERE state = 'pending'",
      )) {
        bench.answer(row['hold_id'] as string, 'deny');
      }
    });
  }
  await bench.verify();
});

it('keeps every rule while everything happens at once', async () => {
  const policy = asking('1s');
  const bench = newBench(policy);
  const clients = await Promise.all(
    Array.from({ length: 3 }, async () => (await bench.open()).client),
  );
  let over = false;
  const calling_ = clients.flatMap((client) =>
    ['a', 'b'].map(async (id) => {
      while (!over) await remove(client, id);
    }),
  );

  // Approvals, refusals, new policies and new definitions, with no order.
  // On a slow machine it goes on until enough happened to judge.
  const start = performance.now();
  const sawEnough = () =>
    bench.effects().length > 5 && bench.records('void').length > 0;
  for (let i = 0; ; i++) {
    const ms = performance.now() - start;
    if (ms > 40_000 || (ms > 8_000 && i % 10 === 0 && sawEnough())) break;
    bench.withLedger((ledger) => {
      if (i % 9 === 8) {
        const text = bench.writePolicy({ ...policy, note: String(i) });
        activatePolicy(parsePolicy(text), ledger, 'os:test');
      }
    });
    if (i % 11 === 10) {
      bench.setFaults(
        i % 2 === 0 ? { volume_delete: 'change-definition' } : {},
      );
    }
    const holds = bench.withLedger((ledger) =>
      ledger.all("SELECT hold_id FROM holds WHERE state = 'pending'"),
    );
    for (const [n, { hold_id }] of holds.entries()) {
      bench.answer(hold_id as string, (i + n) % 7 === 6 ? 'deny' : 'approve');
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  over = true;
  await Promise.all(calling_);

  const approved = new Map<string, unknown>();
  let active: unknown;
  let sent = 0;
  for (const body of bench.records(
    'policy',
    'hold',
    'approval',
    'void',
    'intent',
    'outcome',
  )) {
    const holdId = body['holdId'] as string;
    switch (body['kind']) {
      case 'policy':
        active = body['policyDigest'];
        break;
      case 'approval':
        if (body['decision'] === 'approve') approved.set(holdId, body);
        break;
      case 'void':
        approved.delete(holdId);
        break;
      case 'intent':
        // Under the active policy, with an approval that is not used again.
        expect(body['policyDigest']).toBe(active);
        expect(approved.delete(holdId)).toBe(true);
        break;
      case 'outcome':
        if (body['outcome'] !== 'not-sent') sent++;
    }
  }
  expect(sent).toBeGreaterThan(5);
  expect(bench.effects()).toHaveLength(sent);
  expect(bench.records('void').length).toBeGreaterThan(0);
  expect(await bench.verify()).toMatchObject({ openIntents: [], irregular: 0 });
});
