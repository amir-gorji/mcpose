import { expect, it } from 'vitest';
import type { Policy } from '../policy/schema.js';
import { calling, textOf, useBenches } from './wrap.helpers.js';

const newBench = useBenches();

const policy: Partial<Policy> = {
  mode: 'enforce',
  defaults: { repeatWindow: 0 },
  tools: {
    volume_delete: { effect: 'change', decision: 'allow', limits: ['two'] },
    volume_restore: { effect: 'change', decision: 'allow' },
  },
  limits: {
    two: {
      quantity: { count: true },
      scope: { identity: true },
      window: '24h',
      max: '2',
    },
  },
};

it('waits for the wrappers to end, and frees nothing for the next one', async () => {
  const bench = newBench(policy);
  const rotate = (...more: string[]) =>
    bench.run([
      'ledger',
      'rotate',
      '--reason',
      'test',
      ...more,
      '--state',
      bench.dir,
    ]);
  const first = await bench.open();
  const remove = async (client: typeof first.client, id: string) =>
    textOf(await client.callTool(calling('volume_delete', { id })));
  expect(await remove(first.client, 'a')).toBe('volume_delete done');

  expect(await rotate()).toMatchObject({
    code: 1,
    stdout: '',
    stderr: expect.stringContaining('Stop every wrapper') as string,
  });
  // The wrapper noticed nothing, and its ledger is still the one in place.
  expect(await remove(first.client, 'b')).toBe('volume_delete done');
  expect(bench.records('intent')).toHaveLength(2);

  bench.setFaults({ volume_restore: 'act-then-error' });
  await first.client.callTool(calling('volume_restore', { id: 'a' }));
  bench.setFaults({});
  // Killed, so that it leaves the log of the database behind.
  first.child.kill('SIGKILL');
  await first.exited;
  expect(await rotate()).toMatchObject({ code: 0, stderr: '' });

  const second = await bench.open();
  expect(await remove(second.client, 'c')).toContain('limits.two');
  second.child.stdin!.end();
  await second.exited;
  expect(await rotate('--reset-limits')).toMatchObject({ code: 0 });
  const third = await bench.open();
  expect(await remove(third.client, 'c')).toBe('volume_delete done');
  expect(bench.effects().map(({ tool }) => tool)).toEqual([
    'volume_delete',
    'volume_delete',
    'volume_restore',
    'volume_delete',
  ]);
  const report = await bench.verify();
  expect(report.unresolved).toMatchObject([{ tool: 'volume_restore' }]);
  expect(report.previous).toMatchObject({ limits: 'reset', carried: 1 });
});
