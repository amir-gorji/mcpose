import { lookup } from 'node:dns';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { announcingHolds, isForbidden } from '../approval/notify.js';
import { openLedger } from '../ledger/store.js';
import { loadPolicy, policyDigest } from '../policy/load.js';
import type { Policy } from '../policy/schema.js';
import { digestOf, samples } from './ledger.helpers.js';
import { calling, textOf, useBenches } from './wrap.helpers.js';

const newBench = useBenches();

vi.mock('node:dns', async (original) => {
  const dns = await original<typeof import('node:dns')>();
  return { ...dns, lookup: vi.fn(dns.lookup) };
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
});

/** A webhook that answers as the test says, and what it was sent. */
async function hook(
  answer: (response: ServerResponse, request: IncomingMessage) => void,
) {
  const got: { path: string; body: Record<string, unknown> }[] = [];
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => (text += String(chunk)));
    request.on('end', () => {
      const body = JSON.parse(text) as Record<string, unknown>;
      got.push({ path: request.url!, body });
      answer(response, request);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    server.close();
    server.closeAllConnections();
  });
  const { port } = server.address() as AddressInfo;
  return { got, url: `http://127.0.0.1:${port}/secret-path` };
}

const asking = (notify: Policy['notify']): Partial<Policy> => ({
  mode: 'enforce',
  defaults: { holdWait: '0s' },
  tools: { volume_delete: { effect: 'change', decision: 'ask' } },
  approvers: { dana: { tokenSha256: digestOf('dana') } },
  ...(notify && { notify }),
});

async function held(notify: Policy['notify']) {
  const bench = newBench(asking(notify));
  const { client, stderr } = await bench.open();
  const remove = () =>
    client.callTool(calling('volume_delete', { id: 'argument-a' }));
  const started = performance.now();
  const text = textOf(await remove());
  const took = performance.now() - started;
  const holdId = /H-[0-9A-Z-]{14}/.exec(text)![0];
  return { bench, remove, stderr, took, holdId };
}

it.each([undefined, false, true])(
  'tells the webhook about a hold, with includeSummary %s',
  async (includeSummary) => {
    const { got, url } = await hook((response) => response.end());
    const { bench, remove, stderr, holdId } = await held({
      webhook: url,
      ...(includeSummary !== undefined && { includeSummary }),
    });
    await expect.poll(() => got, { timeout: 5_000 }).toHaveLength(1);
    const [{ body }] = got as [(typeof got)[0]];
    expect(body).toEqual({
      holdId,
      tool: 'volume_delete',
      identity: { iss: 'local', sub: 'ops-agent' },
      expiresAt: expect.stringMatching(/Z$/) as string,
      ...(includeSummary === true && {
        summary: expect.stringContaining('"argument-a"') as string,
      }),
    });
    if (!includeSummary) {
      expect(JSON.stringify(got)).not.toContain('argument-a');
    }
    // A call that joins the hold opens none.
    await remove();
    expect(bench.answer(holdId)).toEqual({ recorded: true });
    expect(textOf(await remove())).toContain('volume_delete done');
    expect(got).toHaveLength(1);
    expect(stderr()).toBe('');
  },
);

/** Opens a hold in a ledger that tells the webhook, and collects its notes. */
function opening(notify: Policy['notify'], count = 1) {
  const bench = newBench(asking(notify));
  const policy = loadPolicy(bench.dir);
  const digest = policyDigest(policy);
  const notes: string[] = [];
  const ledger = openLedger({ stateDir: bench.dir, keys: bench.keys });
  const announcing = announcingHolds(ledger, {
    currentPolicy: () => ({ policy, digest }),
    diagnose: (text) => notes.push(text),
  });
  const open = (policyDigest = digest) =>
    announcing.transaction((tx) => {
      for (let i = 0; i < count; i++) {
        tx.append({ ...samples.hold, holdId: `H-${i}`, policyDigest });
      }
    });
  cleanups.push(() => announcing.close());
  return { open, notes, announcing };
}

describe('a hold that opens', () => {
  it('is announced after its commit, and only then', async () => {
    const { got, url } = await hook((response) => response.end());
    const { open, notes, announcing } = opening({ webhook: url });
    expect(() =>
      announcing.transaction((tx) => {
        tx.append(samples.hold);
        throw new Error('undone');
      }),
    ).toThrow('undone');
    // Under a policy that is not the active one it has ended already.
    open(digestOf('other'));
    open();
    await expect.poll(() => got).toHaveLength(1);
    expect(got[0]!.body).toEqual({
      holdId: 'H-0',
      tool: 'volume_delete',
      identity: samples.hold.identity,
      expiresAt: samples.hold.expiresAt,
    });
    expect([...announcing.read()].at(-1)!.body['holdId']).toBe('H-0');
    expect(announcing.all('SELECT * FROM holds')).toEqual([]);
    expect(notes).toEqual([]);
  });

  it.each<[string, string, Parameters<typeof hook>[0]]>([
    ['an error', 'status 500', (r) => r.writeHead(500).end()],
    ['a cut connection', 'ECONNRESET', (r) => r.destroy()],
    [
      'a redirect',
      'status 307',
      (r, { url }) => r.writeHead(307, { location: `${url}/x` }).end(),
    ],
  ])('leaves a note after %s', async (_, reason, answer) => {
    const { got, url } = await hook(answer);
    const { open, notes } = opening({ webhook: url });
    open();
    await expect.poll(() => notes).toHaveLength(1);
    expect(notes[0]).toContain(`was not told about H-0: `);
    expect(notes[0]).toContain(reason);
    expect(got).toHaveLength(1);
  });

  it('does not collect connections to a webhook that hangs', async () => {
    const { got, url } = await hook(() => {});
    const { open, notes } = opening({ webhook: url }, 30);
    open();
    await expect.poll(() => got).toHaveLength(20);
    expect(notes).toHaveLength(10);
    await expect.poll(() => notes, { timeout: 10_000 }).toHaveLength(30);
    expect(notes.at(-1)).toContain('no answer');
  });

  it('is not announced to a name that leads to a forbidden address', async () => {
    const { open, notes } = opening({
      webhook: 'http://metadata.example/secret-path',
    });
    vi.mocked(lookup).mockImplementationOnce(((
      _: string,
      __: object,
      done: (error: null, found: object[]) => void,
    ) => done(null, [{ address: '169.254.169.254', family: 4 }])) as never);
    open();
    await expect.poll(() => notes).toHaveLength(1);
    expect(notes[0]).toContain('link-local or metadata');
    expect(notes[0]).not.toContain('example');
  });
});

describe('a webhook that', () => {
  it.each<[string, string, Parameters<typeof hook>[0]]>([
    ['never answers', 'no answer', () => {}],
    [
      'redirects',
      'status 307',
      (r, { url }) => r.writeHead(307, { location: `${url}/elsewhere` }).end(),
    ],
  ])('%s changes nothing about the call', async (_, reason, answer) => {
    const { got, url } = await hook(answer);
    const { bench, remove, stderr, took, holdId } = await held({
      webhook: url,
    });
    expect(took).toBeLessThan(2_000);
    expect(bench.answer(holdId)).toEqual({ recorded: true });
    expect(textOf(await remove())).toContain('volume_delete done');
    expect(bench.effects()).toHaveLength(1);
    await expect.poll(stderr, { timeout: 10_000 }).toContain(reason);
    expect(stderr()).toContain(`was not told about ${holdId}`);
    expect(stderr()).not.toContain('secret-path');
    expect(got.map(({ path }) => path)).toEqual(['/secret-path']);
  });

  it.each([
    'http://169.254.169.254/latest/secret-path',
    'http://0xa9fea9fe/secret-path',
    'http://[::ffff:169.254.169.254]/secret-path',
  ])('is at %s is never asked', async (webhook) => {
    const { stderr, holdId } = await held({ webhook });
    await expect.poll(stderr, { timeout: 5_000 }).toContain(holdId);
    expect(stderr()).toContain('link-local or metadata');
    expect(stderr()).not.toContain('secret-path');
  });
});

it.each([
  ['169.254.169.254', true],
  ['169.254.0.1', true],
  ['100.100.100.200', true],
  ['fe80::1', true],
  ['fe80::1%eth0', true],
  ['fd00:ec2::254', true],
  ['::ffff:169.254.169.254', true],
  ['::ffff:a9fe:a9fe', true],
  ['64:ff9b::a9fe:a9fe', true],
  ['127.0.0.1', false],
  ['10.0.0.1', false],
  ['169.253.0.1', false],
  ['::1', false],
  ['2606:4700::1111', false],
  ['::ffff:10.0.0.1', false],
])('knows whether %s is one to keep away from', (address, forbidden) => {
  expect(isForbidden(address)).toBe(forbidden);
});
