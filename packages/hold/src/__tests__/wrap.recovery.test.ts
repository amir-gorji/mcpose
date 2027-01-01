import { expect, it, vi } from 'vitest';
import { calling, COUNTING, useBenches } from './wrap.helpers.js';

const newBench = useBenches();
type Bench = ReturnType<typeof newBench>;

const remove = calling('volume_delete', { id: 'a' });

/** Moves every deadline into the past, in place of waiting for it. */
const passDeadlines = (bench: Bench) =>
  bench.withLedger((ledger) =>
    ledger.transaction((tx) => tx.run('UPDATE actions SET deadline = 1')),
  );

it.each([
  ['die-before-send', 0],
  ['die-after-answer', 1],
] as const)(
  'the next wrapper settles what a killed one left (%s)',
  async (fault, effects) => {
    const bench = newBench();
    const { client, exited } = await bench.open(COUNTING, fault);
    client.callTool(remove).catch(() => {});
    expect(await exited).toBe('SIGKILL');

    // Inside the deadline nobody touches it.
    await bench.open();
    expect(bench.records('outcome')).toEqual([]);

    passDeadlines(bench);
    const next = await bench.open();
    expect(bench.records('outcome')).toEqual([
      expect.objectContaining({
        outcome: 'unknown',
        detail: 'deadline',
        settledBy: bench.records('start').at(-1)!['writer'],
      }),
    ]);
    expect(bench.effects()).toHaveLength(effects);

    const read = await next.client.callTool(calling('volume_list', {}));
    expect(read.isError).toBeFalsy();
    const change = await next.client.callTool(calling('credit_issue', {}));
    expect(change.isError).toBeFalsy();
    expect(await bench.verify()).toMatchObject({
      settledByDeadline: 1,
      openIntents: [],
      unresolved: [{ tool: 'volume_delete' }],
    });
  },
);

it('a second wrapper leaves the calls of a live one alone', async () => {
  const bench = newBench();
  // Longer than a second wrapper takes to start, also on a slow machine.
  bench.setFaults({ volume_delete: 'slow 10000' });
  const first = await bench.open();
  const pending = first.client.callTool(remove);
  await vi.waitFor(() => expect(bench.effects()).toHaveLength(1), 5_000);
  const second = await bench.open();
  await second.client.callTool(calling('credit_issue', {}));
  expect(bench.records('outcome')).toHaveLength(1);
  expect((await pending).isError).toBeFalsy();
  expect(await bench.verify()).toMatchObject({
    settledByDeadline: 0,
    openIntents: [],
    unresolved: [],
  });
});

it.skipIf(process.platform === 'win32')(
  'an answer that waited while its wrapper was paused is not lost',
  async () => {
    const bench = newBench({ defaults: { upstreamTimeout: '2s' } });
    bench.setFaults({ volume_delete: 'slow 500' });
    const first = await bench.open();
    const pending = first.client.callTool(remove);
    await vi.waitFor(() => expect(bench.effects()).toHaveLength(1), {
      timeout: 5_000,
      interval: 10,
    });
    first.child.kill('SIGSTOP');
    passDeadlines(bench);
    await bench.open();
    expect(bench.records('outcome')).toEqual([
      expect.objectContaining({ detail: 'deadline' }),
    ]);
    // By now the answer is there and the time limit has passed too.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    first.child.kill('SIGCONT');

    expect((await pending).isError).toBeFalsy();
    expect(bench.records('outcome', 'late-answer', 'resolution')).toEqual([
      expect.objectContaining({ detail: 'deadline' }),
      expect.objectContaining({ kind: 'late-answer', observed: 'succeeded' }),
      expect.objectContaining({ kind: 'resolution', by: 'late-answer' }),
    ]);
    expect(await bench.verify()).toMatchObject({
      settledByDeadline: 1,
      lateAnswers: 1,
      conflicts: 0,
      unresolved: [],
    });
  },
);
