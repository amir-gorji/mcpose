import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpUpstream } from './http-upstream.js';
import { calling, textOf, useBenches } from './wrap.helpers.js';

const newBench = useBenches();
type Bench = ReturnType<typeof newBench>;

const TOKEN = 'MARK-credential';
let servers: HttpUpstream[] = [];
afterEach(async () => {
  for (const server of servers) await server.stop();
  servers = [];
});
async function newServer(era?: 'legacy' | 'modern') {
  const server = await new HttpUpstream(era).start();
  servers.push(server);
  return server;
}

const HEADER = ['--header-env', 'Authorization=API_AUTH'];

/** Everything that the wrapper wrote anywhere, as one text. */
const written = (bench: Bench) =>
  bench.withLedger((ledger) =>
    JSON.stringify([
      [...ledger.read()],
      ...['payloads', 'actions', 'meta'].map((table) =>
        ledger.all(`SELECT * FROM ${table}`),
      ),
    ]),
  );

describe.each(['legacy', 'modern'] as const)(
  'a server of the %s era',
  (era) => {
    it('is listed, called and recorded, and its credential is not', async () => {
      const server = await newServer(era);
      server.text = `you sent Bearer ${TOKEN}`;
      const bench = newBench();
      bench.env['API_AUTH'] = `Bearer ${TOKEN}`;
      const { client, stderr, child, exited } = await bench.open([
        ...['--url', server.url, ...HEADER],
      ]);
      const { tools } = await client.listTools();
      expect(tools.map(({ name }) => name)).toEqual(['look', 'change']);
      const result = await client.callTool(calling('change', { n: 1 }));
      server.next('tools/call', (_, response) => {
        response.writeHead(500);
        response.end(server.text);
      });
      const failed = await client.callTool(calling('change', { n: 2 }));
      child.stdin!.end();
      expect(await exited).toBe(0);

      expect(server.effects).toBe(1);
      for (const { headers } of server.received) {
        expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
      }
      expect(textOf(result)).toBe('you sent [credential removed]');
      expect(textOf(failed)).toContain('The outcome of this call is unknown');
      expect(bench.records('outcome')).toEqual([
        expect.objectContaining({ outcome: 'succeeded' }),
        expect.objectContaining({ outcome: 'unknown' }),
      ]);
      expect(bench.records('start', 'intent')).toEqual(
        Array.from(
          { length: 3 },
          () => expect.objectContaining({ upstream: 'infra' }) as object,
        ),
      );
      const everything = [
        written(bench),
        stderr(),
        JSON.stringify([tools, result, failed]),
      ].join('\n');
      expect(everything).not.toContain(TOKEN);
      expect(everything).not.toContain(new URL(server.url).port);
      await bench.verify();
    });
  },
);

it('a lost answer is unknown, and a server that is down got nothing', async () => {
  const server = await newServer();
  const bench = newBench();
  const { client } = await bench.open(['--url', server.url]);
  server.next('tools/call', (_, response) => void response.destroy());
  const lost = await client.callTool(calling('change'));
  expect(textOf(lost)).toContain('The outcome of this call is unknown');
  await server.stop();
  const down = await client.callTool(calling('change'));
  expect(textOf(down)).toContain('was not sent');
  await server.start();
  expect((await client.callTool(calling('change'))).isError).toBeFalsy();
  expect(
    bench.records('outcome').map(({ outcome, detail }) => [outcome, detail]),
  ).toEqual([
    ['unknown', 'disconnect'],
    ['failed', 'not-written'],
    ['succeeded', undefined],
  ]);
});

it('an answer that is too large is unknown, and the wrapper goes on', async () => {
  const server = await newServer();
  const bench = newBench();
  const { client, stderr } = await bench.open(['--url', server.url]);
  server.text = 'x'.repeat(11 * 1024 * 1024);
  const lost = await client.callTool(calling('change'));
  expect(textOf(lost)).toContain('The outcome of this call is unknown');
  server.text = 'ok';
  expect((await client.callTool(calling('change'))).isError).toBeFalsy();
  expect(server.effects).toBe(2);
  expect(
    bench.records('outcome').map(({ outcome, detail }) => [outcome, detail]),
  ).toEqual([
    ['unknown', 'disconnect'],
    ['succeeded', undefined],
  ]);
  expect(stderr()).toContain('more than 10 MiB');
});

it('init sets up a server by its address, with the credential in a file', async () => {
  const server = await newServer();
  const bench = newBench();
  const state = join(bench.dir, 'new');
  writeFileSync(join(bench.dir, 'auth'), `Bearer ${TOKEN}\n`, { mode: 0o600 });
  const { code, stdout, stderr } = await bench.run([
    ...['init', '--state', state, '--url', server.url],
    ...['--header-file', 'Authorization=auth'],
  ]);
  expect(code).toBe(0);
  expect(stdout + stderr).not.toContain(TOKEN);

  const { mcpServers } = JSON.parse(/^\{$.*?^\}$/ms.exec(stdout)![0]) as {
    mcpServers: Record<string, { command: string; args: string[] }>;
  };
  const client = new Client({ name: 'client', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({
      ...mcpServers['http-upstream']!,
      env: bench.env,
      cwd: '/',
    }),
  );
  try {
    await client.callTool(calling('change'));
  } finally {
    await client.close();
  }
  expect(server.effects).toBe(1);
  for (const { headers } of server.received) {
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
  }
});

describe('the command line', () => {
  /** Runs wrap to its end, for a command line that cannot work. */
  async function refused(options: string[], env: Record<string, string> = {}) {
    const bench = newBench();
    Object.assign(bench.env, env);
    writeFileSync(join(bench.dir, 'open'), TOKEN);
    chmodSync(join(bench.dir, 'open'), 0o644);
    writeFileSync(join(bench.dir, 'empty'), '\n', { mode: 0o600 });
    const { code, stdout, stderr } = await bench.run([
      ...['wrap', '--state', bench.dir, ...options],
    ]);
    expect(stdout).toBe('');
    expect(stderr).not.toContain('MARK');
    return { code, stderr };
  }
  const https = ['--url', 'https://mcp.invalid/mcp'];

  it.each([
    'http://mcp.invalid/mcp',
    'http://10.0.0.1/mcp',
    'http://localhost.mcp.invalid/mcp',
    'http://127.0.0.1.mcp.invalid/mcp',
    'http://0.0.0.0:1/mcp',
  ])('refuses plain http to another machine: %s', async (url) => {
    const { code, stderr } = await refused(['--url', url]);
    expect(code).toBe(2);
    expect(stderr).toContain('plain http');
  });

  it.each([
    'http://127.0.0.1:1/mcp',
    'http://[::1]:1/mcp',
    'http://localhost:1/mcp',
  ])('accepts it on this machine: %s', async (url) => {
    // Nobody listens on port 1, so it gets as far as the connection.
    const { code, stderr } = await refused(['--url', url]);
    expect(code).toBe(1);
    expect(stderr).toContain('could not be reached');
  });

  it('accepts it elsewhere when told to', async () => {
    const server = await newServer();
    const { client } = await newBench().open([
      ...['--url', server.url.replace('127.0.0.1', '0.0.0.0')],
      '--allow-insecure-upstream',
    ]);
    expect((await client.listTools()).tools).toHaveLength(2);
  });

  it.each([
    ['a password in the address', ['--url', 'https://me:MARK@mcp.invalid/']],
    ['a name in the address', ['--url', 'https://MARK@mcp.invalid/']],
    ['another protocol', ['--url', 'ftp://MARK.invalid/']],
    ['no address at all', ['--url', 'MARK']],
    ['a server twice', [...https, '--', 'MARK']],
    ['headers for a command', [...HEADER, '--', 'MARK']],
    ['a header value', [...https, '--header-env', 'Authorization: MARK']],
    ['no header name', [...https, '--header-env', '=MARK']],
    ['a variable that is not set', [...https, '--header-env', 'X-Key=MARK']],
    ['a value of two lines', [...https, '--header-env', 'X-Key=TWO']],
    ['a value outside ASCII', [...https, '--header-env', 'X-Key=WIDE']],
    [
      'a header twice',
      [...https, ...HEADER, '--header-env', 'authorization=OK'],
    ],
    ['a header of the protocol', [...https, '--header-env', 'Mcp-Name=OK']],
    ['a file that is not there', [...https, '--header-file', 'X-Key=MARK']],
    ['a file open to others', [...https, '--header-file', 'X-Key=open']],
    ['an empty file', [...https, '--header-file', 'X-Key=empty']],
  ])('refuses %s, and repeats nothing', async (_, options) => {
    const { code } = await refused(options, {
      API_AUTH: 'MARK',
      OK: 'MARK',
      TWO: 'MARK\nHost: MARK',
      WIDE: 'MARK\u{e9}',
    });
    expect(code).toBe(2);
  });
});
