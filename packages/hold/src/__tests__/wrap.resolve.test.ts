import { expect, it } from 'vitest';
import type { Policy } from '../policy/schema.js';
import { calling, textOf, useBenches } from './wrap.helpers.js';

const newBench = useBenches();

const policy = (settleAfter: string): Partial<Policy> => ({
  mode: 'enforce',
  defaults: { settleAfter, repeatWindow: 0 },
  tools: {
    volume_delete: { effect: 'change', decision: 'allow', limits: ['one'] },
  },
  limits: {
    one: {
      quantity: { count: true },
      scope: { identity: true },
      window: '24h',
      max: '1',
    },
  },
});

it('lets an operator find and resolve a call with no known outcome', async () => {
  const bench = newBench(policy('5m'));
  const { client, stderr } = await bench.open();
  const remove = async (id: string) =>
    textOf(await client.callTool(calling('volume_delete', { id })));
  const run = (...args: string[]) =>
    bench.run(['resolve', ...args, '--state', bench.dir]);
  expect((await run('--list')).stdout).toBe('no call has an unknown outcome\n');

  bench.setFaults({ volume_delete: 'act-then-error' });
  await remove('a');
  bench.setFaults({});
  const actionId = /mcpose-hold resolve (a-\w+)/.exec(stderr())![1]!;
  const { stdout, code } = await run('--list');
  expect(code).toBe(0);
  expect(stdout).toMatch(
    new RegExp(
      `^ACTION .*\\n${actionId}  volume_delete  local/ops-agent  \\S+Z  reported-error\\n$`,
    ),
  );

  const failed = [actionId, '--failed', '--note', 'MARK'];
  expect(await run(...failed)).toMatchObject({
    code: 1,
    stdout: '',
    stderr: expect.stringContaining('can still wait at the server') as string,
  });
  expect(bench.records('resolution')).toEqual([]);
  expect(await remove('b')).toContain('limits.one');

  bench.activate(policy('0s'));
  expect(await run(...failed)).toEqual({
    code: 0,
    stdout: `action ${actionId} is resolved as failed\n`,
    stderr: '',
  });
  expect(await run(...failed)).toMatchObject({ code: 1 });
  expect(bench.records('resolution')).toHaveLength(1);
  expect(JSON.stringify(bench.records('resolution'))).not.toContain('MARK');
  expect(await remove('b')).toBe('volume_delete done');
  expect(bench.effects()).toHaveLength(2);
  expect(await bench.verify()).toMatchObject({ resolved: 1, unresolved: [] });

  // Only the active policy can say how long to wait.
  bench.writePolicy({ note: 'not active' });
  expect(await run(...failed)).toMatchObject({ code: 2 });
});

it.each([
  [[]],
  [['a-1']],
  [['a-1', '--note', 'x']],
  [['a-1', '--succeeded', '--failed', '--note', 'x']],
  [['a-1', '--succeeded']],
  [['a-1', '--succeeded', '--note', ' ']],
  [['a-1', 'a-2', '--succeeded', '--note', 'x']],
  [['a-1', '--list']],
  [['--list', '--failed']],
])('takes no command line like resolve %j', async (args) => {
  const bench = newBench();
  expect(await bench.run(['resolve', ...args])).toMatchObject({ code: 2 });
});
