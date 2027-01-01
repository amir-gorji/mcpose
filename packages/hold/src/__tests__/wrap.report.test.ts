import { hostname } from 'node:os';
import { expect, it } from 'vitest';
import { HttpUpstream } from './http-upstream.js';
import { calling, COUNTING, useBenches } from './wrap.helpers.js';

const newBench = useBenches();

it('makes a card of a real run that names nothing of it', async () => {
  const upstream = await new HttpUpstream().start();
  const bench = newBench({
    identity: 'ZQagent',
    upstream: 'ZQupstream',
    tools: { change: { effect: 'change', decision: 'ask' } },
  });
  try {
    const { client, child, exited } = await bench.open(['--url', upstream.url]);
    await client.callTool(calling('change', { secret: 'ZQargument' }));
    await client.callTool(calling('look', {}));
    child.stdin!.end();
    await exited;
  } finally {
    await upstream.stop();
  }
  const { code, stdout } = await bench.run([
    'report',
    '--share',
    '--state',
    bench.dir,
  ]);
  expect(code).toBe(0);
  expect(stdout).toContain('upstream real');
  expect(stdout).toContain('calls 2 (2 changing)');
  const { host, hostname: address } = new URL(upstream.url);
  for (const own of ['ZQ', 'look', address, host, 'http', bench.dir]) {
    expect(stdout).not.toContain(own);
  }
  expect(stdout.split(/[\s,()]+/)).not.toContain(hostname());
});

it('knows the test upstream by the name that it gives itself', async () => {
  const bench = newBench();
  const { client, child, exited } = await bench.open(COUNTING);
  await client.callTool(calling('volume_delete', { id: 'a' }));
  child.stdin!.end();
  await exited;
  const report = (...args: string[]) =>
    bench.run(['report', ...args, '--state', bench.dir]);
  expect((await report('--share')).stdout).toContain('upstream demo');
  expect((await report()).stdout).toMatch(/volume_delete +1 +1 +0 /);
});
