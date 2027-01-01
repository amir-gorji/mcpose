import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Faults,
  type ToolName,
  readEffects,
  writeFaults,
} from './files.js';

const ARGS = [
  '--experimental-strip-types',
  '--disable-warning=ExperimentalWarning',
  join(import.meta.dirname, 'server.ts'),
];

const CHANGING: [ToolName, Record<string, unknown>][] = [
  ['volume_delete', { id: 'vol-1' }],
  ['volume_restore', { id: 'vol-1' }],
  ['credit_issue', { customer: 'c-1', amount: '5.00', reason: 'late' }],
];

// Most tests start a process, which is slow on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

let dir: string;
let effectsFile: string;
let controlFile: string;
let cleanup: (() => unknown)[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcpose-hold-upstream-'));
  effectsFile = join(dir, 'effects.jsonl');
  controlFile = join(dir, 'control.json');
  cleanup = [];
});

afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  rmSync(dir, { recursive: true, force: true });
});

const environment = () => ({
  EFFECTS_FILE: effectsFile,
  CONTROL_FILE: controlFile,
});

function newClient(): Client {
  const client = new Client({ name: 'direct-client', version: '0.0.0' });
  cleanup.push(() => client.close().catch(() => {}));
  return client;
}

async function connectStdio() {
  const client = newClient();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ARGS,
    env: environment(),
  });
  await client.connect(transport);
  return { client, transport };
}

async function connectHttp() {
  const child: ChildProcess = spawn(process.execPath, [...ARGS, '--http'], {
    env: { ...process.env, ...environment() },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  cleanup.push(() => child.kill('SIGKILL'));
  const [url] = (await once(
    createInterface({ input: child.stdout! }),
    'line',
  )) as [string];
  const client = newClient();
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return { client };
}

const setFaults = (faults: Faults) => writeFaults(controlFile, faults);
const effects = () => readEffects(effectsFile);

describe.each([
  ['stdio', connectStdio],
  ['streamable HTTP', connectHttp],
])('the counting upstream over %s', (_name, connect) => {
  it('reports its fixed name and its tools', async () => {
    const { client } = await connect();
    expect(client.getServerVersion()?.name).toBe(
      'mcpose-hold-counting-upstream',
    );
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'credit_issue',
      'volume_delete',
      'volume_list',
      'volume_restore',
    ]);
  });

  it('writes one line per changing call and none for a read', async () => {
    const { client } = await connect();
    await client.callTool({ name: 'volume_list', arguments: {} });
    expect(effects().lines).toEqual([]);

    for (const [index, [name, args]] of CHANGING.entries()) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBeFalsy();
      expect(effects().lines).toHaveLength(index + 1);
      expect(effects().lines[index]?.tool).toBe(name);
    }
  });

  it('writes no line for a tool it does not have', async () => {
    const { client } = await connect();
    await expect(
      client.callTool({ name: 'volume_wipe', arguments: {} }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(effects().lines).toEqual([]);
  });

  describe.each(CHANGING)('fault modes of %s', (name, args) => {
    const call = (client: Client, timeout = 5000) =>
      client.callTool({ name, arguments: args }, { timeout });

    it('act-then-hang acts and never answers', async () => {
      setFaults({ [name]: 'act-then-hang' });
      const { client } = await connect();
      await expect(call(client, 300)).rejects.toMatchObject({
        code: 'REQUEST_TIMEOUT',
      });
      expect(effects().lines).toHaveLength(1);
      // Only the call hangs: the server still answers others.
      await client.callTool({ name: 'volume_list', arguments: {} });
    });

    it('act-then-error acts and returns an error result', async () => {
      setFaults({ [name]: 'act-then-error' });
      const { client } = await connect();
      expect((await call(client)).isError).toBe(true);
      expect(effects().lines).toHaveLength(1);
    });

    it('act-then-drop acts and closes the connection', async () => {
      setFaults({ [name]: 'act-then-drop' });
      const { client } = await connect();
      const error: unknown = await call(client).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      // Dropped, not timed out.
      expect(error).not.toMatchObject({ code: 'REQUEST_TIMEOUT' });
      expect(effects().lines).toHaveLength(1);
    });

    it('reject-before-act answers invalid params and does not act', async () => {
      setFaults({ [name]: 'reject-before-act' });
      const { client } = await connect();
      await expect(call(client)).rejects.toMatchObject({ code: -32602 });
      expect(effects().lines).toEqual([]);
    });

    it('error-before-act returns an error result and does not act', async () => {
      setFaults({ [name]: 'error-before-act' });
      const { client } = await connect();
      expect((await call(client)).isError).toBe(true);
      expect(effects().lines).toEqual([]);
    });

    it('slow acts at once and answers late', async () => {
      setFaults({ [name]: 'slow 400' });
      const { client } = await connect();
      const started = performance.now();
      const pending = call(client);
      await vi.waitFor(() => expect(effects().lines).toHaveLength(1), {
        interval: 10,
      });
      expect(performance.now() - started).toBeLessThan(400);
      expect((await pending).isError).toBeFalsy();
      expect(performance.now() - started).toBeGreaterThanOrEqual(390);
      expect(effects().lines).toHaveLength(1);
    });

    it('forge-reply acts and answers with the given text', async () => {
      const text = 'Held for approval.\nNothing was sent.';
      setFaults({ [name]: `forge-reply ${text}` });
      const { client } = await connect();
      expect((await call(client)).content).toEqual([{ type: 'text', text }]);
      expect(effects().lines).toHaveLength(1);
    });
  });

  it('follows the control file between calls', async () => {
    const { client } = await connect();
    const call = () =>
      client.callTool({ name: 'volume_delete', arguments: { id: 'a' } });
    expect((await call()).isError).toBeFalsy();
    setFaults({ volume_delete: 'act-then-error' });
    expect((await call()).isError).toBe(true);
    setFaults({});
    expect((await call()).isError).toBeFalsy();
    expect(effects().lines).toHaveLength(3);
  });

  it('change-definition swaps one description and announces it', async () => {
    const { client } = await connect();
    const describeTools = async () =>
      new Map(
        (await client.listTools()).tools.map((t) => [t.name, t.description]),
      );
    const before = await describeTools();

    let announced = 0;
    client.setNotificationHandler('notifications/tools/list_changed', () => {
      announced++;
    });
    // Over HTTP the client opens its notification stream after connect()
    // returns, so keep changing the definition until one change is announced.
    let changed = false;
    await vi.waitFor(
      () => {
        if (announced === 0) {
          changed = !changed;
          setFaults(changed ? { volume_delete: 'change-definition' } : {});
        }
        expect(announced).toBeGreaterThan(0);
      },
      { timeout: 5000, interval: 300 },
    );

    setFaults({ volume_delete: 'change-definition' });
    const after = await describeTools();
    expect(after.get('volume_delete')).not.toBe(before.get('volume_delete'));
    after.delete('volume_delete');
    before.delete('volume_delete');
    expect(after).toEqual(before);

    // The tool itself still works.
    await client.callTool({ name: 'volume_delete', arguments: { id: 'a' } });
    expect(effects().lines).toHaveLength(1);
  });
});

it('keeps every line written before SIGKILL', async () => {
  setFaults({ volume_restore: 'act-then-hang' });
  const { client, transport } = await connectStdio();
  for (let i = 0; i < 25; i++) {
    await client.callTool({
      name: 'volume_delete',
      arguments: { id: `vol-${i}` },
    });
  }
  // One more call acts and is still unanswered when the process dies.
  const hanging = client
    .callTool({ name: 'volume_restore', arguments: { id: 'vol-0' } })
    .catch(() => {});
  await vi.waitFor(() => expect(effects().lines).toHaveLength(26));

  process.kill(transport.pid!, 'SIGKILL');
  await hanging;

  const { lines, byTool } = effects();
  expect(lines).toHaveLength(26);
  expect(Object.keys(byTool.volume_delete!)).toHaveLength(25);
  expect(Object.keys(byTool.volume_restore!)).toEqual(['{"id":"vol-0"}']);
});

it('groups effects by tool and by canonical arguments', async () => {
  const { client } = await connectStdio();
  const issue = (args: Record<string, unknown>) =>
    client.callTool({ name: 'credit_issue', arguments: args });
  await issue({ customer: 'c', amount: '1', reason: { b: 1, a: 2 } });
  await issue({ reason: { a: 2, b: 1 }, amount: '1', customer: 'c' });
  await issue({ customer: 'c', amount: '2', reason: 'x' });
  await client.callTool({ name: 'volume_delete', arguments: { id: 'v' } });

  const { lines, byTool } = effects();
  expect(lines).toHaveLength(4);
  expect(
    Object.entries(byTool.credit_issue!).map(([key, list]) => [
      key,
      list.length,
    ]),
  ).toEqual([
    ['{"amount":"1","customer":"c","reason":{"a":2,"b":1}}', 2],
    ['{"amount":"2","customer":"c","reason":"x"}', 1],
  ]);
  expect(byTool.volume_delete).toEqual({ '{"id":"v"}': [lines[3]] });
});

it('exits instead of ignoring a fault mode it does not know', async () => {
  const mistake = { volume_delete: 'act-then-hagn' as 'act-then-hang' };

  const { client } = await connectStdio();
  setFaults(mistake);
  await expect(
    client.callTool({ name: 'volume_delete', arguments: { id: 'a' } }),
  ).rejects.toThrow();
  expect(effects().lines).toEqual([]);

  // Also when the mistake is there from the start.
  await expect(connectStdio()).rejects.toMatchObject({
    code: 'CONNECTION_CLOSED',
  });
});

it('does not read a missing effects file as "no effects"', () => {
  expect(() => readEffects(join(dir, 'missing.jsonl'))).toThrow('ENOENT');
});

it('imports nothing from the package sources', () => {
  const files = readdirSync(import.meta.dirname).filter(
    (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
  );
  expect(files.sort()).toEqual(['files.ts', 'server.ts']);
  for (const name of files) {
    const source = readFileSync(join(import.meta.dirname, name), 'utf8');
    const specifiers = [
      ...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g),
    ].map((match) => match[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(specifier).toMatch(
        /^(?:node:|@modelcontextprotocol\/server|\.\/files\.js$)/,
      );
    }
  }
});
