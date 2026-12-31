import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client as FirstMajorClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport as FirstMajorTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { Policy } from '../policy/schema.js';
import {
  Bench,
  buildCommand,
  COUNTING,
  SCRIPTED,
  textOf,
} from './wrap.helpers.js';

// Every test here starts several processes, which is slow on a busy machine.
vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });

let build: ReturnType<typeof buildCommand>;
let benches: Bench[] = [];

beforeAll(() => {
  build = buildCommand();
});
afterAll(() => build.remove());
afterEach(async () => {
  const done = benches;
  benches = [];
  for (const bench of done) await bench.close();
});

function newBench(policy?: Partial<Policy>): Bench {
  const bench = new Bench(build.root, policy);
  benches.push(bench);
  return bench;
}

const id = (value: string) => ({ id: value });
const calling = (name: string, args?: object) => ({
  name,
  ...(args && { arguments: args as Record<string, unknown> }),
});

describe('a client over stdio', () => {
  const info = { name: 'client', version: '0.0.0' };
  const secondMajor = (mode: 'legacy' | 'auto') => async (bench: Bench) => {
    const client = new Client(info, { versionNegotiation: { mode } });
    await client.connect(new StdioClientTransport(bench.command()));
    return client;
  };
  const firstMajor = async (bench: Bench) => {
    const client = new FirstMajorClient(info);
    await client.connect(new FirstMajorTransport(bench.command()));
    return client;
  };

  it.each([
    ['of the first SDK major', firstMajor],
    ['of the second SDK major', secondMajor('legacy')],
    ['of the second SDK major on the new revision', secondMajor('auto')],
  ])('%s lists tools and calls them', async (_, connect) => {
    const bench = newBench();
    const client = await connect(bench);
    try {
      expect(client.getServerCapabilities()).toEqual({
        tools: { listChanged: true },
      });
      const { tools } = await client.listTools();
      expect(tools.map(({ name }) => name).sort()).toEqual([
        'credit_issue',
        'volume_delete',
        'volume_list',
        'volume_restore',
      ]);
      const read = await client.callTool(calling('volume_list', {}));
      expect(textOf(read)).toBe('vol-1\nvol-2');
      const change = await client.callTool(
        calling('volume_delete', id('vol-1')),
      );
      // The newer revision adds the server's name to each result.
      expect(change).toMatchObject({
        content: [{ type: 'text', text: 'volume_delete done' }],
      });
      expect(bench.effects()).toEqual([
        expect.objectContaining({
          tool: 'volume_delete',
          arguments: '{"id":"vol-1"}',
        }),
      ]);
    } finally {
      await client.close();
    }
    expect((await bench.verify()).calls).toMatchObject({
      changing: 1,
      reads: 1,
      observed: 2,
    });
  });
});

describe('the trail of a wrapped server', () => {
  it('has the intent before the server sees the call', async () => {
    const bench = newBench();
    const { client } = await bench.open(SCRIPTED);
    await client.callTool(calling('change', { n: 1 }));

    const seen = bench.log().find(({ records }) => records)!.records!;
    expect(seen.at(-1)).toMatchObject({ kind: 'intent', tool: 'change' });
    expect(seen.map(({ kind }) => kind)).not.toContain('outcome');

    const [intent] = bench.records('intent');
    const [start] = bench.records('start');
    const [outcome] = bench.records('outcome');
    expect(start).toMatchObject({
      mode: 'observe',
      upstream: 'infra',
      upstreamServer: 'scripted',
      packageVersion: expect.any(String) as string,
    });
    expect(intent).toMatchObject({
      mode: 'observe',
      identity: { iss: 'local', sub: 'ops-agent' },
      upstream: 'infra',
      leg: 0,
      effect: 'change',
      decision: 'deny',
      ruleId: 'defaults.undeclared',
      writer: start!['writer'],
    });
    expect(
      Date.parse(intent!['deadline'] as string) -
        Date.parse(intent!['at'] as string),
    ).toBeGreaterThan(124_000);
    expect(outcome).toMatchObject({
      actionId: intent!['actionId'],
      outcome: 'succeeded',
      settledBy: start!['writer'],
    });
  });

  it('has one record for a read, written after the call', async () => {
    const bench = newBench();
    const { client } = await bench.open(SCRIPTED);
    await client.callTool(calling('lookup', { n: 1 }));
    const seen = bench.log().find(({ records }) => records)!.records!;
    expect(seen.map(({ kind }) => kind)).toEqual([
      'genesis',
      'policy',
      'start',
    ]);
    const after = bench.records('read', 'intent', 'outcome');
    expect(after).toEqual([
      expect.objectContaining({ kind: 'read', tool: 'lookup', result: 'ok' }),
    ]);
  });

  it('says what the policy would have done, and lets every call pass', async () => {
    const bench = newBench();
    const { client } = await bench.open();
    for (const tool of ['volume_delete', 'volume_restore', 'credit_issue']) {
      const result = await client.callTool(calling(tool, id('a')));
      expect(result.isError).toBeFalsy();
    }
    expect(bench.effects()).toHaveLength(3);
    expect(
      bench.records('intent').map(({ decision, ruleId }) => [decision, ruleId]),
    ).toEqual([
      ['ask', 'tools.volume_delete'],
      ['deny', 'tools.volume_restore'],
      ['deny', 'defaults.undeclared'],
    ]);
    const all = bench.withLedger((ledger) => [...ledger.read()]);
    for (const { body } of all) {
      if (body['kind'] === 'genesis' || body['kind'] === 'policy') continue;
      expect(body['mode']).toBe('observe');
    }
  });

  it('holds arguments and results only as commitments', async () => {
    const bench = newBench();
    const { client } = await bench.open(SCRIPTED);
    const answer = {
      result: { content: [{ type: 'text', text: 'MARK-result' }] },
    };
    for (const tool of ['lookup', 'change']) {
      await client.callTool(calling(tool, { secret: 'MARK-args', answer }));
    }
    bench.withLedger((ledger) => {
      expect(JSON.stringify([...ledger.read()])).not.toContain('MARK');
      const payloads = ledger.all('SELECT part, body FROM payloads');
      expect(payloads).toHaveLength(4);
      for (const { body } of payloads) expect(body).toContain('MARK');
    });
  });

  it('names a changed definition, and the client hears of it', async () => {
    const bench = newBench();
    const changed = vi.fn();
    const { client } = await bench.open(COUNTING, undefined, {
      listChanged: {
        tools: { autoRefresh: false, debounceMs: 0, onChanged: changed },
      },
    });
    const call = () => client.callTool(calling('volume_delete', id('a')));
    await call();
    bench.setFaults({ volume_delete: 'change-definition' });
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), 5_000);
    await call();
    await call();
    const [first, second, third] = bench
      .records('intent')
      .map(({ definitionDigest }) => definitionDigest);
    expect(second).not.toBe(first);
    expect(third).toBe(second);
  });
});

describe('what passes through', () => {
  it.each(['legacy', 'modern'])(
    'keeps the call and strips _meta, with a server of the %s era',
    async (era) => {
      const bench = newBench();
      bench.env['ERA'] = era;
      const { client } = await bench.open(SCRIPTED);
      const progress: unknown[] = [];
      const result = await client.request(
        {
          method: 'tools/call',
          params: {
            ...calling('change', { progress: 2, nested: { b: [1, null] } }),
            _meta: { 'example/conversation': 'c-1' },
          },
        },
        { onprogress: (step) => progress.push(step) },
      );
      expect(result).toEqual({
        content: [{ type: 'text', text: 'ok' }],
        extra: { kept: true },
      });
      expect(progress).toEqual([
        { progress: 1, message: 'step 1' },
        { progress: 2, message: 'step 2' },
      ]);

      const { tools } = await client.listTools();
      expect(tools.map(({ name }) => name)).toEqual(['lookup', 'change']);

      const sent = bench.log().map(({ message }) => message);
      const call = sent.find(({ method }) => method === 'tools/call')!;
      expect(call.params).toMatchObject({
        name: 'change',
        arguments: { progress: 2, nested: { b: [1, null] } },
      });
      expect(JSON.stringify(sent)).not.toContain('example/conversation');
      // Neither side is offered anything but tools.
      const opening = sent.find(({ method }) =>
        ['initialize', 'server/discover'].includes(method),
      )!;
      const offered =
        opening.params!['capabilities'] ??
        opening.params!._meta?.['io.modelcontextprotocol/clientCapabilities'];
      expect(offered).toEqual({});
      expect(client.getServerCapabilities()).toEqual({
        tools: { listChanged: true },
      });
      expect(client.getInstructions()).toBe('Do as the arguments say.');
    },
  );

  it('keeps arguments that were left out left out', async () => {
    const bench = newBench();
    const { client } = await bench.open(SCRIPTED);
    await client.callTool(calling('change'));
    const { message } = bench.log().find(({ records }) => records)!;
    expect(message.params).not.toHaveProperty('arguments');
  });

  it('passes on an error of the server', async () => {
    const bench = newBench();
    const { client } = await bench.open(SCRIPTED);
    const answer = { error: { code: -32050, message: 'busy', data: { a: 1 } } };
    await expect(
      client.callTool(calling('lookup', { answer })),
    ).rejects.toMatchObject({ code: -32050, data: { a: 1 } });
    expect(bench.records('read')).toEqual([
      expect.objectContaining({ result: 'error' }),
    ]);
  });

  it('carries a result just below the size limit of the SDK', async () => {
    const bench = newBench();
    const { client } = await bench.open(SCRIPTED);
    const size = 10 * 1024 * 1024 - 1_000;
    for (const tool of ['change', 'lookup']) {
      const result = await client.callTool(calling(tool, { size }));
      expect(textOf(result)).toHaveLength(size);
    }
    expect(bench.records('outcome', 'read')).toEqual([
      expect.objectContaining({
        outcome: 'succeeded',
        resultCommitment: expect.any(String) as string,
      }),
      expect.objectContaining({
        result: 'ok',
        resultCommitment: expect.any(String) as string,
      }),
    ]);
    await bench.verify();
  });

  it('loses the connection on a result above it, and says so', async () => {
    const bench = newBench();
    const { client, exited } = await bench.open(SCRIPTED);
    const result = await client.callTool(
      calling('change', { size: 11 * 1024 * 1024 }),
    );
    expect(result.isError).toBe(true);
    expect(await exited).toBe(1);
    expect(bench.records('outcome')).toEqual([
      expect.objectContaining({ outcome: 'unknown' }),
    ]);
  });
});

describe('a call that cannot be recorded is not sent', () => {
  it('while another process keeps the ledger locked', async () => {
    const bench = newBench();
    const { client } = await bench.open();
    const other = new DatabaseSync(join(bench.dir, 'ledger.db'));
    other.exec('BEGIN IMMEDIATE');
    const call = () => client.callTool(calling('volume_delete', id('a')));
    const refused = await call();
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain('was not sent');
    expect(bench.effects()).toEqual([]);

    other.exec('ROLLBACK');
    other.close();
    expect((await call()).isError).toBeFalsy();
    expect(bench.effects()).toHaveLength(1);
    expect(bench.records('intent')).toHaveLength(1);
  });

  it('when the ledger is gone, and then the wrapper ends', async () => {
    const bench = newBench();
    const { client, exited, stderr } = await bench.open();
    const path = join(bench.dir, 'ledger.db');
    renameSync(path, `${path}.moved`);
    const refused = await client.callTool(calling('volume_delete', id('a')));
    expect(refused.isError).toBe(true);
    expect(await exited).toBe(70);
    expect(stderr()).toContain('moved or replaced');
    expect(bench.effects()).toEqual([]);
  });

  it.each([
    ['a name too long for a record', 'x'.repeat(257), {}],
    [
      'arguments nested too deeply',
      'volume_delete',
      Array.from({ length: 2_000 }).reduce<object>((v) => ({ v }), {}),
    ],
  ])('with %s', async (_, name, args) => {
    const bench = newBench();
    const { client } = await bench.open();
    const refused = await client.callTool(calling(name, args));
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain('was not sent');
    expect(bench.records('intent', 'refusal')).toEqual([]);
    expect(bench.effects()).toEqual([]);
    const next = await client.callTool(calling('volume_delete', id('a')));
    expect(next.isError).toBeFalsy();
  });
});

describe('a client that gives up', () => {
  const settled = (bench: Bench) =>
    vi.waitFor(
      () => {
        const [outcome] = bench.records('outcome');
        expect(outcome).toBeDefined();
        return outcome!;
      },
      { timeout: 10_000, interval: 50 },
    );

  it('does not cancel a change that was sent, and its outcome is kept', async () => {
    const bench = newBench();
    bench.setFaults({ volume_delete: 'slow 1000' });
    const { client } = await bench.open();
    await expect(
      client.callTool(calling('volume_delete', id('a')), { timeout: 300 }),
    ).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
    expect(bench.records('outcome')).toEqual([]);
    expect(await settled(bench)).toMatchObject({ outcome: 'succeeded' });
    expect(bench.effects()).toHaveLength(1);
    // The connection is as good as before.
    await client.callTool(calling('volume_list', {}));
  });

  it('sends no cancellation for a change, and one for a read', async () => {
    const bench = newBench();
    const { client } = await bench.open(SCRIPTED);
    const cancelled = () =>
      bench
        .log()
        .filter(({ message }) => message.method === 'notifications/cancelled');
    const give = (tool: string) =>
      client
        .callTool(calling(tool, { silent: true }), { timeout: 200 })
        .catch(() => {});
    await give('change');
    await client.callTool(calling('lookup', {}));
    expect(cancelled()).toEqual([]);

    await give('lookup');
    await vi.waitFor(() => expect(cancelled()).toHaveLength(1), 5_000);
    await vi.waitFor(
      () =>
        expect(bench.records('read').at(-1)).toMatchObject({
          result: 'no-answer',
        }),
      5_000,
    );
  });

  it.each([
    [
      'disappears',
      (child: { stdin: { destroy(): void } }) => child.stdin.destroy(),
    ],
    [
      'is asked to stop it',
      (child: { kill(s: 'SIGTERM'): void }) => child.kill('SIGTERM'),
    ],
  ])('and %s leaves the wrapper to record the outcome', async (_, leave) => {
    const bench = newBench();
    bench.setFaults({ volume_delete: 'slow 1000' });
    const { client, child, exited } = await bench.open();
    client.callTool(calling('volume_delete', id('a'))).catch(() => {});
    await vi.waitFor(() => expect(bench.effects()).toHaveLength(1), 5_000);
    expect(bench.records('outcome')).toEqual([]);
    leave(child as never);
    expect(await exited).toBe(0);
    expect(bench.records('outcome')).toEqual([
      expect.objectContaining({ outcome: 'succeeded' }),
    ]);
  });
});

describe('a process that dies in mid-call', () => {
  it('is the server: the outcome is unknown, and the wrapper ends', async () => {
    const bench = newBench();
    bench.setFaults({ volume_delete: 'act-then-drop' });
    const { client, exited, stderr } = await bench.open();
    const result = await client.callTool(calling('volume_delete', id('a')));
    expect(result.isError).toBe(true);
    expect(await exited).toBe(1);
    expect(stderr()).toContain('the server closed the connection');
    expect(bench.effects()).toHaveLength(1);
    expect(bench.records('intent', 'outcome')).toEqual([
      expect.objectContaining({ kind: 'intent' }),
      expect.objectContaining({ outcome: 'unknown' }),
    ]);
  });

  it.each([
    ['between the intent and the send', 'die-before-send', 0],
    ['between the send and the outcome', 'die-after-answer', 1],
  ] as const)(
    'is the wrapper %s: the intent stays open',
    async (_, fault, effects) => {
      const bench = newBench();
      const { client, exited } = await bench.open(COUNTING, fault);
      client.callTool(calling('volume_delete', id('a'))).catch(() => {});
      expect(await exited).toBe('SIGKILL');
      expect(bench.effects()).toHaveLength(effects);
      expect(await bench.verify()).toMatchObject({
        calls: { changing: 1 },
        openIntents: [{ tool: 'volume_delete' }],
      });

      // Another wrapper goes on with the same ledger.
      const next = await bench.open();
      await next.client.callTool(calling('volume_list', {}));
      expect((await bench.verify()).calls.reads).toBe(1);
    },
  );
});

it('records calls in parallel from several wrappers in one trail', async () => {
  const bench = newBench();
  bench.setFaults({ volume_delete: 'slow 50' });
  const clients = await Promise.all(
    Array.from({ length: 3 }, async () => (await bench.open()).client),
  );
  const results = await Promise.all(
    clients.flatMap((client, c) =>
      Array.from({ length: 20 }, (_, i) =>
        client.callTool(
          i % 4 === 0
            ? calling('volume_list', {})
            : calling('volume_delete', id(`${c}-${i}`)),
        ),
      ),
    ),
  );
  expect(results.filter(({ isError }) => isError)).toEqual([]);

  const sent = bench.effects().map((effect) => effect.arguments);
  expect(sent).toHaveLength(45);
  expect(new Set(sent).size).toBe(45);
  expect(await bench.verify()).toMatchObject({
    calls: { changing: 45, reads: 15 },
    openIntents: [],
    unresolved: [],
    irregular: 0,
  });
});

describe('wrap refuses to start', () => {
  it('with a policy file that is not the active one', async () => {
    const bench = newBench();
    bench.writePolicy({ identity: 'someone-else' });
    const { exited, stderr } = bench.start();
    expect(await exited).toBe(2);
    expect(stderr()).toContain('policy activate');
  });

  it('in enforce mode, which it cannot keep yet', async () => {
    const bench = newBench();
    bench.writePolicy({ mode: 'enforce', tools: {} });
    const { exited, stderr } = bench.start();
    expect(await exited).toBe(2);
    expect(stderr()).toContain('does not support yet');
  });

  it('without a server that answers', async () => {
    const bench = newBench();
    const missing = bench.start([join(bench.dir, 'missing')]);
    expect(await missing.exited).toBe(1);
    expect(missing.stderr()).toContain('could not be started');
    writeFileSync(join(bench.dir, 'quits.mjs'), '');
    const quits = bench.start([process.execPath, join(bench.dir, 'quits.mjs')]);
    expect(await quits.exited).toBe(1);
    expect(bench.records('start')).toEqual([]);
  });

  it('without a server command, and leaves a --help after -- alone', async () => {
    const bench = newBench();
    const none = bench.start([]);
    expect(await none.exited).toBe(2);
    expect(none.stderr()).toContain('after --');
    const help = bench.start([join(bench.dir, 'missing'), '--help']);
    expect(await help.exited).toBe(1);
  });
});

it('says nothing of the approval mechanism to the client', async () => {
  const bench = newBench();
  const { client } = await bench.open(SCRIPTED);
  const said = [
    client.getServerVersion(),
    client.getInstructions(),
    await client.listTools(),
    await client.callTool(calling('x'.repeat(300))),
  ];
  expect(JSON.stringify(said)).not.toContain('mcpose-hold');
});
