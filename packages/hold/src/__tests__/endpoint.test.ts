import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request, type RequestListener } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { Policy } from '../policy/schema.js';
import { main } from '../main.js';
import { digestOf, digestShown } from './ledger.helpers.js';
import { calling, textOf, useBenches } from './wrap.helpers.js';

const newBench = useBenches();
type Bench = ReturnType<typeof newBench>;

/** Tokens in the form of real ones, so that nothing here looks like a secret. */
const tokenOf = (name: string) => name.padEnd(43, '-');
const DANA = tokenOf('dana');
const ERIN = tokenOf('erin');

const ask = { effect: 'change', decision: 'ask' } as const;
const asking = (more: Partial<Policy> = {}): Partial<Policy> => ({
  mode: 'enforce',
  defaults: { holdWait: '0s' },
  tools: {
    volume_delete: { ...ask, approvers: ['dana'] },
    volume_restore: ask,
  },
  approvers: {
    dana: { tokenSha256: digestOf(DANA) },
    erin: { tokenSha256: digestOf(ERIN) },
  },
  ...more,
});

const call = (client: Client, tool = 'volume_delete', id = 'a') =>
  client.callTool(calling(tool, { id }));
const holdIn = (result: object) => /H-[0-9A-Z-]{14}/.exec(textOf(result))![0];

const SERVE = ['approvals', 'serve', '--listen', '127.0.0.1:0'];

/** Waits until an endpoint says where it is. */
async function urlIn(said: () => string): Promise<string> {
  let url = '';
  await expect
    .poll(() => (url = /http:\S+/.exec(said())?.[0] ?? ''), {
      timeout: 10_000,
    })
    .not.toBe('');
  return url;
}

/** The endpoint as a process of its own. */
async function serveApart(bench: Bench) {
  const { child, exited, said } = bench.background(SERVE);
  const stop = () => {
    child.kill('SIGTERM');
    return exited;
  };
  return { url: await urlIn(said), said, stop };
}

/** Runs a command in this process, so that its coverage counts. */
async function run(...args: string[]) {
  let stdout = '';
  let stderr = '';
  const output = {
    stdout: (text: string) => void (stdout += text),
    stderr: (text: string) => void (stderr += text),
  };
  const code = await main(args, output, {});
  return { code, stdout, stderr };
}

const running: (() => Promise<number>)[] = [];
afterEach(async () => {
  for (const stop of running.splice(0)) await stop();
});

/** The endpoint in this process. */
async function serve(bench: Bench, ...options: string[]) {
  let text = '';
  const add = (more: string) => void (text += more);
  const said = () => text;
  const before = new Set(process.listeners('SIGTERM'));
  const ended = main(
    [...SERVE, ...options, '--state', bench.dir],
    { stdout: add, stderr: add },
    {},
  );
  const url = await urlIn(said);
  const [onSignal] = process
    .listeners('SIGTERM')
    .filter((listener) => !before.has(listener));
  const stop = () => {
    onSignal!('SIGTERM');
    return ended;
  };
  running.push(stop);
  return { url, said, stop };
}

/** A wrapper with one held call, and the endpoint beside it. */
async function setUp(policy = asking(), ...options: string[]) {
  const bench = newBench(policy);
  const { client } = await bench.open();
  const holdId = holdIn(await call(client));
  return { bench, client, holdId, ...(await serve(bench, ...options)) };
}

interface Asking {
  token?: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/** One request, with any header and any body. */
function send(url: string, { token, method, headers, body }: Asking = {}) {
  return new Promise<{
    status: number;
    headers: Record<string, unknown>;
    text: string;
    json: Record<string, unknown>;
  }>((resolve, reject) => {
    request(
      url,
      {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: {
          ...(token !== undefined && { authorization: `Bearer ${token}` }),
          ...(body !== undefined && { 'content-type': 'application/json' }),
          ...headers,
        },
      },
      (response) => {
        let text = '';
        response.on('data', (chunk) => (text += String(chunk)));
        response.on('end', () =>
          resolve({
            status: response.statusCode!,
            headers: response.headers,
            text,
            json: JSON.parse(text === '' ? '{}' : text) as Record<
              string,
              unknown
            >,
          }),
        );
      },
    )
      .on('error', reject)
      .end(body);
  });
}

const digestFor = (bench: Bench, holdId: string) =>
  bench.withLedger((ledger) => digestShown(ledger, holdId));
const yes = (bench: Bench, holdId: string) =>
  JSON.stringify({ authorizationDigest: digestFor(bench, holdId) });

describe('a second person', () => {
  it('gets a token, reads the held call, and approves it once', async () => {
    const bench = newBench({ ...asking(), tools: {}, approvers: {} });
    // The operator names a rule for somebody who has no token yet.
    bench.writePolicy({ ...asking(), approvers: {} });
    const state = ['--state', bench.dir];
    const added = await bench.run(['approver', 'add', 'dana', ...state]);
    expect(added.code).toBe(0);
    expect(added.stdout).toMatch(/^[\w-]{43}\n$/);
    const token = added.stdout.trim();
    expect(added.stderr).not.toContain(token);
    const file = join(bench.dir, 'dana', 'token');
    mkdirSync(join(bench.dir, 'dana'));
    writeFileSync(file, added.stdout, { mode: 0o600 });
    const activated = await bench.run(['policy', 'activate', ...state]);
    expect(activated.code).toBe(0);

    const { url, said, stop } = await serveApart(bench);
    const wrapper = await bench.open();
    const { client } = wrapper;
    const holdId = holdIn(await call(client));

    const remote = ['--url', url, '--token-file', file];
    const listed = await bench.run(['holds', ...remote]);
    expect(listed.stdout).toMatch(
      new RegExp(`\\n${holdId}  volume_delete  local/ops-agent .* pending\\n$`),
    );
    const approved = await bench.run(
      ['approve', holdId, ...remote],
      undefined,
      'y\n',
    );
    expect(approved).toMatchObject({ code: 0, stderr: '' });
    expect(approved.stdout).toContain('\narguments   {"id":"a"}\n');
    expect(approved.stdout).toMatch(
      /approved by dana over separate-principal\. It is sent when the client next asks, once\.\n$/,
    );
    expect(bench.effects()).toEqual([]);
    await call(client);
    expect(bench.effects()).toHaveLength(1);
    expect(textOf(await call(client))).toContain('is held');
    expect(bench.effects()).toHaveLength(1);
    expect(bench.records('approval')).toEqual([
      expect.objectContaining({
        holdId,
        approver: 'dana',
        channel: 'separate-principal',
      }),
    ]);
    const second = await bench.run(['deny', '--all', ...remote]);
    expect(second.stdout).toMatch(/denied by dana over separate-principal\n$/);

    expect(await stop()).toBe(0);
    // The token is in the file of its owner, and nowhere else.
    const { approvers } = JSON.parse(
      readFileSync(join(bench.dir, 'policy.json'), 'utf8'),
    ) as Policy;
    expect(approvers).toEqual({ dana: { tokenSha256: digestOf(token) } });
    const places = readdirSync(bench.dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map(({ name }) => readFileSync(join(bench.dir, name), 'latin1'));
    expect(places.length).toBeGreaterThan(4);
    for (const text of [...places, said(), wrapper.stderr()]) {
      expect(text).not.toContain(token);
    }
    for (const text of [said(), wrapper.stderr()]) {
      expect(text).not.toContain(digestOf(token));
      expect(text).not.toContain('"a"');
    }
    await bench.verify();
  });

  it('can be answered only once, whoever is quicker', async () => {
    const bench = newBench(asking());
    const { client } = await bench.open();
    const { url } = await serveApart(bench);
    for (let round = 1; round <= 5; round++) {
      const holdId = holdIn(
        await call(client, 'volume_restore', String(round)),
      );
      const body = yes(bench, holdId);
      const answers = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          send(
            `${url}/v1/holds/${holdId}/${i % 3 === 0 ? 'deny' : 'approve'}`,
            {
              token: i % 2 === 0 ? DANA : ERIN,
              body,
            },
          ),
        ),
      );
      const statuses = answers.map(({ status }) => status).sort();
      expect(statuses).toEqual([200, ...Array<number>(19).fill(409)]);
      expect(bench.records('approval')).toHaveLength(round);
    }
    await bench.verify();
  });
});

describe('the endpoint', () => {
  it('says nothing to a caller without a token of an approver', async () => {
    const { bench, client, holdId, url } = await setUp();
    const body = yes(bench, holdId);
    const path = `${url}/v1/holds/${holdId}`;
    const attempts: [string, Asking][] = [
      [path, {}],
      [path, { token: '' }],
      [path, { token: digestOf(DANA) }],
      [`${path}/approve`, { token: tokenOf('eve'), body }],
      [`${path}/approve?token=${DANA}`, { body }],
      [`${path}/approve`, { headers: { authorization: DANA }, body }],
      [`${path}/approve`, { headers: { cookie: `token=${DANA}` }, body }],
      [`${url}/v1/none`, {}],
    ];
    const texts = new Set<string>();
    for (const [at, options] of attempts) {
      const { status, text } = await send(at, options);
      expect([401, 429]).toContain(status);
      if (status === 401) texts.add(text);
    }
    expect([...texts]).toEqual(['{"error":"a valid token is needed"}\n']);
    expect(bench.records('approval')).toEqual([]);
    await call(client);
    expect(bench.effects()).toEqual([]);
  });

  it('shows an approver only the holds that they may answer', async () => {
    const { bench, client, holdId, url } = await setUp();
    const open = holdIn(await call(client, 'volume_restore'));
    const idsFor = async (token: string) => {
      const { json } = await send(`${url}/v1/holds`, { token });
      return (json['holds'] as { holdId: string }[]).map((h) => h.holdId);
    };
    expect(await idsFor(DANA)).toEqual([holdId, open]);
    expect(await idsFor(ERIN)).toEqual([open]);
    const erin = { token: ERIN };
    const body = yes(bench, holdId);
    // The same words for a hold of somebody else and for one that is not there.
    const none = await send(`${url}/v1/holds/H-0000-0000-0000`, erin);
    for (const [path, options] of [
      [holdId, erin],
      [`${holdId}/approve`, { ...erin, body }],
      [`${holdId}/deny`, { ...erin, body: '{}' }],
    ] as const) {
      const { status, text } = await send(`${url}/v1/holds/${path}`, options);
      expect({ status, text }).toEqual({ status: 403, text: none.text });
    }
    expect(bench.records('approval')).toEqual([]);
  });

  it('shows the call and takes an answer about that call only', async () => {
    const { bench, client, holdId, url } = await setUp();
    const path = `${url}/v1/holds/${holdId}`;
    const { json, headers } = await send(path, { token: DANA });
    expect(json).toEqual({
      holdId,
      tool: 'volume_delete',
      identity: { iss: 'local', sub: 'ops-agent' },
      openedAt: expect.any(String) as string,
      expiresAt: expect.any(String) as string,
      state: 'pending',
      clientWaiting: false,
      summary: expect.stringContaining('arguments   {"id":"a"}') as string,
      authorizationDigest: digestFor(bench, holdId),
    });
    expect(headers).not.toHaveProperty('set-cookie');
    expect(headers['cache-control']).toBe('no-store');

    const other = holdIn(await call(client, 'volume_delete', 'b'));
    const approve = (body: string, more: Asking = {}) =>
      send(`${path}/approve`, { token: DANA, body, ...more });
    const good = yes(bench, holdId);
    for (const [status, reply] of [
      [409, approve(yes(bench, other))],
      [400, approve('{}')],
      [400, approve('')],
      [400, approve('[]')],
      [400, approve('{"authorizationDigest":1}')],
      [400, approve(good.replace('{', '{"arguments":{"id":"b"},'))],
      [415, approve(good, { headers: { 'content-type': 'text/plain' } })],
      [
        415,
        approve(good, {
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
        }),
      ],
      [413, approve(good.padEnd(16 * 1024 + 1))],
      [413, approve(good.padEnd(500_000))],
      [405, approve(good, { method: 'PUT' })],
      [405, send(`${path}/approve`, { token: DANA })],
      [404, send(`${path}/resolve`, { token: DANA, body: good })],
      [404, send(`${path}?all=1`, { token: DANA })],
    ] as const) {
      expect((await reply).status).toBe(status);
    }
    await expect(approve(good.padEnd(5_000_000))).rejects.toThrow();
    expect(bench.records('approval')).toEqual([]);
    const { status } = await approve(good.padEnd(16 * 1024));
    expect(status).toBe(200);
    const again = await approve(good);
    expect(again.status).toBe(409);
    expect(again.json).toEqual({ error: 'this hold is approved already' });
    expect((await send(path, { token: DANA })).status).toBe(409);
  });

  it('limits failed tokens, and never a right one', async () => {
    const { bench, holdId, url, said } = await setUp();
    const wrong = () => send(`${url}/v1/holds`, { token: tokenOf('eve') });
    for (let i = 0; i < 5; i++) expect((await wrong()).status).toBe(401);
    const sixth = await wrong();
    expect(sixth.status).toBe(429);
    expect(sixth.headers['retry-after']).toBe('60');
    // The agent and the approver can share an address.
    const flood = Array.from({ length: 200 }, wrong);
    const { status } = await send(`${url}/v1/holds/${holdId}/approve`, {
      token: DANA,
      body: yes(bench, holdId),
    });
    expect(status).toBe(200);
    for (const reply of await Promise.all(flood))
      expect(reply.status).toBe(429);
    expect(said().match(/failed tokens/g)).toHaveLength(1);
  });

  it('refuses a request that a web page could send', async () => {
    const { bench, holdId, url } = await setUp(
      asking(),
      ...['--allow-host', 'Hold.Example'],
    );
    const { port } = new URL(url);
    const from = (headers: Record<string, string>) =>
      send(`${url}/v1/holds/${holdId}/approve`, {
        token: DANA,
        body: yes(bench, holdId),
        headers,
      });
    for (const headers of [
      { host: 'evil.example' },
      { host: `evil.example:${port}` },
      { host: `localhost.evil.example:${port}` },
      { host: `127.0.0.1.evil.example` },
      { host: `user@127.0.0.1:${port}` },
      { host: '10.0.0.1' },
      { origin: 'http://evil.example' },
      { origin: url },
      { origin: 'null' },
      { 'sec-fetch-site': 'same-origin' },
    ]) {
      const { status, headers: answered } = await from(headers);
      expect(status).toBe(403);
      expect(JSON.stringify(answered)).not.toMatch(/access-control/i);
    }
    const preflight = await send(`${url}/v1/holds/${holdId}/approve`, {
      method: 'OPTIONS',
      headers: { origin: 'http://evil.example' },
    });
    expect(preflight.status).toBe(403);
    expect(bench.records('approval')).toEqual([]);
    for (const host of [
      `localhost:${port}`,
      '127.0.0.1:9999',
      '[::1]:7465',
      'hold.example',
    ]) {
      const listed = await send(`${url}/v1/holds`, {
        token: DANA,
        headers: { host },
      });
      expect(listed.status).toBe(200);
    }
  });

  it('goes by the active policy, from one request to the next', async () => {
    const { bench, client, holdId, url, said } = await setUp();
    const get = (token: string) => send(`${url}/v1/holds`, { token });
    const next = {
      ...asking(),
      approvers: { dana: asking().approvers!['erin']! },
    };
    // An edit counts from its activation, and until then the old one does.
    bench.writePolicy(next);
    expect((await get(DANA)).status).toBe(200);
    bench.activate(next);
    expect((await get(DANA)).status).toBe(401);
    const { json } = await send(`${url}/v1/holds/${holdId}`, { token: ERIN });
    expect(json).toEqual({ error: 'this hold is voided already' });
    holdIn(await call(client));
    bench.activate({ ...next, note: 'other' });
    bench.writePolicy(next);
    for (let i = 0; i < 3; i++) {
      const { status, json } = await get(ERIN);
      expect({ status, json }).toEqual({
        status: 503,
        json: { error: 'not available now' },
      });
    }
    expect(said().match(/policy\.json has the digest/g)).toHaveLength(1);
  });

  it('gets over a flood of connections', async () => {
    const { url } = await setUp();
    const port = Number(new URL(url).port);
    const flood = Array.from({ length: 700 }, () =>
      connect(port, '127.0.0.1').on('error', () => {}),
    );
    const listing = () =>
      send(`${url}/v1/holds`, { token: DANA }).then(
        ({ status }) => status,
        () => 'cut off',
      );
    await expect.poll(listing, { timeout: 15_000 }).toBe(200);
    for (const socket of flood) socket.destroy();
  });

  it('does not wait for a client that sends nothing', async () => {
    const { url } = await setUp();
    const idle = connect(Number(new URL(url).port), '127.0.0.1');
    idle.write('GET /v1/holds HTTP/1.1\r\n');
    idle.resume();
    const started = performance.now();
    const listed = await send(`${url}/v1/holds`, { token: DANA });
    expect(listed.status).toBe(200);
    await new Promise((resolve) => idle.once('close', resolve));
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});

describe('approvals serve', () => {
  const serving = (bench: Bench, ...args: string[]) =>
    run('approvals', 'serve', ...args, '--state', bench.dir);

  it.each([
    '0.0.0.0:7465',
    '0:7465',
    '192.168.1.1:7465',
    '[::]:7465',
    'example.com:7465',
    '7465',
    '127.0.0.1:99999',
    '127.0.0.1',
  ])('does not listen on %s by itself', async (address) => {
    const { code, stdout } = await serving(
      newBench(asking()),
      '--listen',
      address,
    );
    expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
  });

  it('listens elsewhere when told so, with a warning', async () => {
    // Not a loopback address by its form, and not reachable from outside.
    const { said, url } = await serve(
      newBench(asking()),
      ...['--listen', '[::ffff:127.0.0.1]:0', '--allow-insecure-listen'],
    );
    expect(said()).toContain('has no TLS of its own');
    const at = `http://127.0.0.1:${new URL(url).port}/v1/holds`;
    const from = async (host: string) =>
      (await send(at, { token: DANA, headers: { host } })).status;
    expect(await from('192.168.1.5:7465')).toBe(200);
    expect(await from('evil.example')).toBe(403);
  });

  it('ends when the port is taken or the policy is not the active one', async () => {
    const { bench, url } = await setUp();
    const taken = await serving(bench, '--listen', new URL(url).host);
    expect(taken.code).toBe(1);
    expect(taken.stderr).toContain('EADDRINUSE');
    bench.writePolicy({ ...asking(), note: 'edited' });
    expect((await serving(bench)).code).toBe(2);
  });
});

describe('approver add', () => {
  const add = (bench: Bench, ...args: string[]) =>
    run('approver', 'add', ...args, '--state', bench.dir);

  it('keeps the rest of the file and its mode', async () => {
    const bench = newBench();
    const path = join(bench.dir, 'policy.json');
    const before = JSON.parse(bench.writePolicy(asking())) as Policy;
    chmodSync(path, 0o640);
    const tokens = [];
    for (const id of ['frank', 'grace']) {
      tokens.push((await add(bench, id)).stdout.trim());
    }
    expect(new Set(tokens).size).toBe(2);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      ...before,
      approvers: {
        ...before.approvers,
        frank: { tokenSha256: digestOf(tokens[0]!) },
        grace: { tokenSha256: digestOf(tokens[1]!) },
      },
    });
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(readdirSync(bench.dir).filter((n) => n.startsWith('.'))).toEqual([]);
  });

  it.each([
    ['one that is there', 'dana'],
    ['the agent', 'ops-agent'],
    ['an operating-system user', 'os:dana'],
    ['an escape sequence', '\x1b[2J'],
    ['nothing', ''],
  ])('refuses %s and changes nothing', async (_, id) => {
    const bench = newBench();
    const text = bench.writePolicy(asking());
    const { code, stdout } = await add(bench, id);
    expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
    expect(readFileSync(join(bench.dir, 'policy.json'), 'utf8')).toBe(text);
  });
});

describe('the commands of an approver', () => {
  const servers: ReturnType<typeof createServer>[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.close();
      server.closeAllConnections();
    }
  });
  /** Something else that listens where the endpoint should be. */
  async function other(listener: RequestListener): Promise<string> {
    const server = createServer(listener);
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const withToken = (bench: Bench, mode = 0o600) => {
    const file = join(bench.dir, 'token');
    writeFileSync(file, `${DANA}\n`);
    chmodSync(file, mode);
    return ['--token-file', file];
  };
  const HOLD = 'H-0000-0000-0000';

  it('show nothing that could steer the terminal', async () => {
    const bench = newBench();
    const evil = '\x1b[2J\r\x9b';
    const url = await other(({ url: path, method }, response) => {
      const hold = {
        holdId: path!.endsWith('/holds') ? evil : HOLD,
        tool: evil,
        identity: { iss: evil, sub: evil },
        openedAt: '2027-01-18T10:00:00.000Z',
        expiresAt: '2027-01-18T10:00:00.000Z',
        summary: `${evil}\n`,
        authorizationDigest: 'x',
        holds: [] as object[],
      };
      if (path!.endsWith('/holds')) hold.holds = [{ ...hold }];
      if (method === 'POST') {
        response.statusCode = path!.endsWith('/deny') ? 500 : 409;
      }
      response.end(JSON.stringify(method === 'POST' ? { error: evil } : hold));
    });
    const remote = ['--url', url, ...withToken(bench)];
    for (const args of [
      ['holds'],
      ['approve', HOLD, '--yes'],
      ['deny', HOLD],
    ]) {
      const { stdout, stderr } = await run(...args, ...remote);
      expect(stdout + stderr).toMatch(/^[\n\x20-\x7e]+$/);
      expect(stdout + stderr).toContain('001b[2J');
    }
  });

  it('do not take the token to another address', async () => {
    const bench = newBench();
    const seen: unknown[] = [];
    const target = await other(({ headers }, response) => {
      seen.push(headers.authorization);
      response.end('{"holds":[]}');
    });
    const url = await other((_, response) => {
      response.writeHead(307, { location: `${target}/v1/holds` }).end();
    });
    const result = await run('holds', '--url', url, ...withToken(bench));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('status 307');
    expect(seen).toEqual([]);
  });

  it('end with an error for a token or an endpoint that does not work', async () => {
    const { bench, url, stop } = await setUp();
    const wrong = join(bench.dir, 'wrong');
    writeFileSync(wrong, tokenOf('eve'), { mode: 0o600 });
    const refused = await bench.run([
      ...['holds', '--url', url, '--token-file', wrong],
    ]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('does not accept this token');
    expect(refused.stderr).not.toContain('eve');
    expect(await stop()).toBe(0);
    const gone = await bench.run([
      ...['holds', '--url', url, ...withToken(bench)],
    ]);
    expect(gone.code).toBe(1);
    expect(gone.stderr).toContain('did not answer (ECONNREFUSED)');
  });

  it.each<[string, (bench: Bench) => string[]]>([
    [
      'plain http to another machine',
      (bench) => ['--url', 'http://hold.example', ...withToken(bench)],
    ],
    [
      'a token in the address',
      (bench) => [
        '--url',
        `https://hold.example/?t=${DANA}`,
        ...withToken(bench),
      ],
    ],
    [
      'a password in the address',
      (bench) => [
        '--url',
        `https://x:${DANA}@hold.example`,
        ...withToken(bench),
      ],
    ],
    [
      'a token file that others can read',
      (bench) => ['--url', 'https://hold.example', ...withToken(bench, 0o644)],
    ],
    ['no token file', () => ['--url', 'https://hold.example']],
    ['no address', (bench) => withToken(bench)],
    [
      'a state directory as well',
      (bench) => [
        ...['--url', 'https://hold.example', '--state', bench.dir],
        ...withToken(bench),
      ],
    ],
  ])('refuse %s, and do not repeat it', async (_, options) => {
    const bench = newBench();
    const { code, stdout, stderr } = await bench.run([
      ...['holds', ...options(bench)],
    ]);
    expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
    expect(stderr).not.toContain(DANA);
  });
});
