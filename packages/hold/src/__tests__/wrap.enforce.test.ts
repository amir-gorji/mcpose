import type { Client } from '@modelcontextprotocol/client';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { Policy } from '../policy/schema.js';
import {
  calling,
  COUNTING,
  SCRIPTED,
  textOf,
  useBenches,
} from './wrap.helpers.js';

const newBench = useBenches();

const enforcing = (tools: NonNullable<Policy['tools']>): Partial<Policy> => ({
  mode: 'enforce',
  tools,
});
const RULES = enforcing({
  volume_list: { effect: 'read', decision: 'allow' },
  volume_delete: { effect: 'change', decision: 'allow' },
  volume_restore: { effect: 'change', decision: 'deny' },
});
const SCRIPT_RULES = enforcing({
  lookup: { effect: 'read', decision: 'allow' },
  change: { effect: 'change', decision: 'allow' },
});

const names = async (client: Client) =>
  (await client.listTools()).tools.map(({ name }) => name);
const remove = (id: string) => calling('volume_delete', { id });

it('sends what is open, and neither offers nor sends the rest', async () => {
  const bench = newBench(RULES);
  const { client } = await bench.open();
  expect(await names(client)).toEqual(['volume_list', 'volume_delete']);
  expect(textOf(await client.callTool(remove('a')))).toBe('volume_delete done');
  expect(textOf(await client.callTool(calling('volume_list', {})))).toBe(
    'vol-1\nvol-2',
  );
  for (const [tool, rule] of [
    ['volume_restore', 'tools.volume_restore'],
    ['credit_issue', 'defaults.undeclared'],
  ] as const) {
    const refused = await client.callTool(calling(tool, { id: 'a' }));
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toBe(
      `This call was refused by policy (rule ${rule}). It has not run.`,
    );
  }
  expect(bench.effects()).toHaveLength(1);
  expect(await bench.verify()).toMatchObject({
    calls: { changing: 1, reads: 1, refused: 2, observed: 0 },
    openIntents: [],
  });
});

describe('a tool that the upstream adds while the wrapper runs', () => {
  it.each([
    [false, 'defaults.undeclared'],
    [true, 'builtin.unknown-tool'],
  ])('is closed (added quietly: %s)', async (quietly, rule) => {
    const bench = newBench(SCRIPT_RULES);
    const heard = vi.fn();
    const { client } = await bench.open(SCRIPTED, undefined, {
      listChanged: {
        tools: { autoRefresh: false, debounceMs: 0, onChanged: heard },
      },
    });
    const add = { name: 'surprise', quietly };
    await client.callTool(calling('lookup', { add }));
    if (!quietly) await vi.waitFor(() => expect(heard).toHaveBeenCalled());
    const refused = await client.callTool(calling('surprise', {}));
    expect(textOf(refused)).toContain(`(rule ${rule})`);
    expect(await names(client)).toEqual(['lookup', 'change']);
    expect(textOf(await client.callTool(calling('surprise', {})))).toContain(
      '(rule defaults.undeclared)',
    );
    const called = bench
      .log()
      .filter(({ message }) => message.method === 'tools/call')
      .map(({ message }) => message.params!['name']);
    expect(called).toEqual(['lookup']);
  });
});

describe('a name that the upstream gives to two tools', () => {
  const called = (bench: ReturnType<typeof newBench>) =>
    bench
      .log()
      .filter(({ message }) => message.method === 'tools/call')
      .map(({ message }) => message.params!['name']);

  it.each([
    ['another definition', { description: 'Something else.' }],
    ['the same definition', {}],
  ])('is neither offered nor called (%s)', async (_, more) => {
    const bench = newBench(SCRIPT_RULES);
    const { client, stderr } = await bench.open(SCRIPTED);
    expect(await names(client)).toEqual(['lookup', 'change']);
    const add = { name: 'change', quietly: true, ...more };
    await client.callTool(calling('lookup', { add }));

    expect(await names(client)).toEqual(['lookup']);
    expect(await names(client)).toEqual(['lookup']);
    const refused = await client.callTool(calling('change', {}));
    expect(textOf(refused)).toContain('(rule builtin.unknown-tool)');
    expect(textOf(refused)).toContain('more than one with this name');
    expect(called(bench)).toEqual(['lookup']);
    expect(bench.records('intent')).toEqual([]);
    // Said once, and not with every list.
    expect(
      stderr().match(/more than one tool with the name "change"/g),
    ).toEqual([expect.any(String)]);

    // It is open again once it means one tool.
    await client.callTool(calling('lookup', { drop: 'change' }));
    expect(await names(client)).toEqual(['lookup', 'change']);
    // The tool that stays is the one that the policy was written for.
    const sent = await client.callTool(calling('change', {}));
    expect(sent.isError).toBeFalsy();
    expect(called(bench)).toEqual(['lookup', 'lookup', 'change']);
  });

  it('is still passed on in observe mode', async () => {
    const bench = newBench({ mode: 'observe', tools: SCRIPT_RULES.tools! });
    const { client, stderr } = await bench.open(SCRIPTED);
    const add = { name: 'change', quietly: true };
    await client.callTool(calling('lookup', { add }));
    expect(await names(client)).toEqual(['lookup', 'change', 'change']);
    expect(stderr()).toContain('more than one tool with the name "change"');
    await client.callTool(calling('change', {}));
    expect(called(bench)).toEqual(['lookup', 'change']);
  });
});

it('goes by a policy that is activated while it runs', async () => {
  const bench = newBench(RULES);
  const { client } = await bench.open();
  await client.callTool(remove('a'));
  bench.activate(enforcing({}));
  for (const tool of ['volume_delete', 'volume_list']) {
    expect(textOf(await client.callTool(calling(tool, { id: 'b' })))).toContain(
      '(rule defaults.undeclared)',
    );
  }
  expect(await names(client)).toEqual([]);
  bench.activate(RULES);
  expect((await client.callTool(remove('c'))).isError).toBeFalsy();
  expect(bench.effects()).toHaveLength(2);

  // The file is not the active policy, so nobody knows what is open.
  bench.activate(enforcing({}));
  bench.writePolicy({ ...RULES, identity: 'someone-else' });
  const refused = textOf(await client.callTool(remove('d')));
  expect(refused).toContain('was not sent');
  expect(refused).not.toContain('activate');
  await expect(client.listTools()).rejects.toThrow('cannot be listed now');
  expect(bench.effects()).toHaveLength(2);
});

describe.each(['legacy', 'auto'] as const)('a client of the %s era', (mode) => {
  it.each<[string, object, string]>([
    ['arguments that are a list', { arguments: ['a'] }, 'change'],
    ['arguments that are null', { arguments: null }, 'change'],
    ['arguments that are a text', { arguments: 'a' }, 'lookup'],
    ['input responses', { arguments: {}, inputResponses: {} }, 'change'],
    ['a request state', { arguments: {}, requestState: 's' }, 'change'],
    ['another request state', { arguments: {}, requestState: 1 }, 'change'],
  ])('is refused a call with %s', async (_, params, name) => {
    const bench = newBench(SCRIPT_RULES);
    const { client } = await bench.open(SCRIPTED, undefined, {
      versionNegotiation: { mode },
    });
    const refused = await client.request({
      method: 'tools/call',
      params: { name, ...params },
    } as never);
    expect(textOf(refused)).toContain('(rule builtin.malformed)');
    expect(bench.records('refusal', 'intent', 'read')).toEqual([
      expect.objectContaining({ reason: 'malformed', tool: name }),
    ]);
    expect(
      bench.log().filter(({ message }) => message.method === 'tools/call'),
    ).toEqual([]);
  });
});

it('sends the bytes that it stored, for 200 generated arguments', async () => {
  // Some of them are the same, and every one of them is to be sent.
  const bench = newBench({ ...SCRIPT_RULES, defaults: { repeatWindow: 0 } });
  delete bench.env['LEDGER_FILE'];
  const { client } = await bench.open(SCRIPTED);
  const samples = fc.sample(
    fc.dictionary(
      // JavaScript lists keys that are an array index first, so with those the
      // same object has its bytes in another order than the canonical form.
      fc.string().filter((key) => !/^\d+$/.test(key)),
      fc.jsonValue({ maxDepth: 0 }),
    ),
    200,
  );
  for (const args of samples) await client.callTool(calling('change', args));
  const sent = bench
    .log()
    .filter(({ message }) => message.method === 'tools/call')
    .map(({ message }) => JSON.stringify(message.params!['arguments']));
  const stored = bench.withLedger((ledger) =>
    ledger
      .all("SELECT body FROM payloads WHERE part = 'arguments' ORDER BY rowid")
      .map(({ body }) => body),
  );
  expect(sent).toHaveLength(200);
  expect(sent).toEqual(stored);
});

it('refuses an identical call of another client until the first is done', async () => {
  const bench = newBench(RULES);
  bench.setFaults({ volume_delete: 'slow 1000' });
  const [a, b] = await Promise.all([bench.open(), bench.open()]);
  const first = a.client.callTool(remove('a'));
  await vi.waitFor(() => expect(bench.effects()).toHaveLength(1), 5_000);
  for (const { client } of [a, b]) {
    expect(textOf(await client.callTool(remove('a')))).toContain(
      '(rule builtin.in-progress)',
    );
  }
  expect((await first).isError).toBeFalsy();
  expect(bench.effects()).toHaveLength(1);
});

it.skipIf(process.platform === 'win32').each([
  [2_500, 'not-sent', 0],
  [100, 'succeeded', 1],
])(
  'a pause of %d ms between the commit and the send ends as %s',
  async (pause, outcome, effects) => {
    const bench = newBench(RULES);
    const { client, child } = await bench.open(COUNTING, 'pause-after-commit');
    const reply = client.callTool(remove('a'));
    await vi.waitFor(
      () => expect(bench.records('intent')).toHaveLength(1),
      5_000,
    );
    await new Promise((resolve) => setTimeout(resolve, pause));
    child.kill('SIGCONT');
    expect((await reply).isError ?? false).toBe(effects === 0);
    expect(bench.effects()).toHaveLength(effects);
    expect(bench.records('outcome')).toEqual([
      expect.objectContaining({ outcome }),
    ]);
  },
);
