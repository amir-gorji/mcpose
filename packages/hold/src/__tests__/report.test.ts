import dgram from 'node:dgram';
import dns from 'node:dns';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerHold } from '../approval/answer.js';
import type { Observation } from '../engine/engine.js';
import { resolveUnknown } from '../engine/resolve.js';
import { version } from '../index.js';
import { main } from '../main.js';
import type { Policy } from '../policy/schema.js';
import {
  failed,
  holdIn,
  HOUR,
  MINUTE,
  rejected,
  T0,
  timeout,
  useSetup,
} from './engine.helpers.js';
import { digestOf } from './ledger.helpers.js';

const credits = {
  quantity: { arg: '/amount', unit: 'ZQunit', decimals: 2 },
  scope: { arg: '/customer' },
  window: '24h',
  max: '100.00',
} as const;

/** Every name that somebody chooses starts with ZQ, so that one is found. */
const policy: Policy = {
  version: 1,
  mode: 'enforce',
  identity: 'ZQagent',
  upstream: 'ZQupstream',
  note: 'ZQnote',
  defaults: { holdWait: '0s', repeatWindow: 0, settleAfter: '0s' },
  tools: {
    ZQlook: { effect: 'read', decision: 'allow' },
    ZQsend: { effect: 'change', decision: 'allow' },
    ZQpay: { effect: 'change', decision: 'allow', limits: ['ZQcredits'] },
    ZQwipe: { effect: 'change', decision: 'ask' },
    ZQbill: { effect: 'change', decision: 'ask' },
    ZQoff: { effect: 'change', decision: 'deny' },
  },
  limits: { ZQcredits: credits },
  approvers: { dana: { tokenSha256: digestOf('dana') } },
};

interface Json {
  verify: { ok: boolean; text: string };
  tools: Record<string, unknown>[];
  wouldHave: unknown[];
  limits: unknown;
  open: { what: string; id: string; next: string }[];
}

const setup = useSetup(policy);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

/** Runs the command on the ledger of the test, at the time of the test. */
async function run(...args: string[]) {
  const { stateDir, file, now } = setup();
  writeFileSync(join(stateDir, 'policy.json'), JSON.stringify(file));
  vi.useFakeTimers({ toFake: ['Date'], now });
  let stdout = '';
  let stderr = '';
  const code = await main(
    ['report', ...args, '--state', stateDir],
    {
      stdout: (text) => (stdout += text),
      stderr: (text) => (stderr += text),
    },
    {},
  );
  vi.useRealTimers();
  return { code, stdout, stderr };
}

const json = async (...args: string[]) =>
  JSON.parse((await run('--json', ...args)).stdout) as Json;

const silent: Observation = { seen: 'disconnect' };

/**
 * Three reads of which one failed, and by tool:
 * ZQsend  3 that succeeded, 1 failed, 2 unknown of which 1 is resolved
 * ZQpay   90 of 100 for one customer, 10 for another, and 1 refused
 * ZQwipe  4 holds: 1 used, 1 declined, 1 expired, 1 pending
 * ZQbill  1 hold that is approved and not used
 * ZQoff   2 refused
 */
async function busyDay() {
  const bench = setup();
  bench.newEngine().start('ZQserver');
  await bench.call('ZQlook', { q: 'ZQargument' });
  await bench.call('ZQlook', {});
  await bench.call('ZQlook', {}, failed);
  for (const id of [1, 2, 3]) await bench.call('ZQsend', { id });
  await bench.call('ZQsend', { id: 4 }, rejected);

  await bench.call('ZQpay', { customer: 'ZQcarol', amount: '90.00' });
  await bench.call('ZQpay', { customer: 'ZQcarol', amount: '10.01' });
  await bench.call('ZQpay', { customer: 'ZQeve', amount: 10 });
  await bench.call('ZQoff', {});
  await bench.call('ZQoff', {});

  bench.approve(holdIn(await bench.call('ZQwipe', { id: 1 })));
  await bench.call('ZQwipe', { id: 1 });
  const declined = holdIn(await bench.call('ZQwipe', { id: 2 }));
  answerHold(
    bench.ledger,
    policy,
    {
      holdId: declined,
      decision: 'deny',
      approver: { channel: 'separate-principal', id: 'dana' },
    },
    () => bench.now,
  );
  await bench.call('ZQwipe', { id: 3 });
  bench.now += 20 * MINUTE;

  await bench.call('ZQsend', { id: 5 }, timeout);
  const resolved = bench.bodies('intent').at(-1)!['actionId'] as string;
  resolveUnknown(
    bench.ledger,
    { actionId: resolved, to: 'succeeded', note: 'ZQsecret', by: 'os:test' },
    { settleAfterMs: 0, now: bench.now },
  );
  await bench.call('ZQsend', { id: 6 }, silent);
  const unknown = bench.bodies('intent').at(-1)!['actionId'] as string;
  const pending = holdIn(await bench.call('ZQwipe', { id: 4 }));
  bench.approve(holdIn(await bench.call('ZQbill', { id: 5 })));
  return { unknown, pending };
}

describe('the report', () => {
  it('has the right number for everything that happened', async () => {
    const { unknown, pending } = await busyDay();
    const report = await json();
    const none = {
      opened: 0,
      used: 0,
      approved: 0,
      declined: 0,
      expired: 0,
      voided: 0,
      pending: 0,
    };
    const tool = (name: string, counts: object, holds = {}) => ({
      tool: name,
      calls: 0,
      succeeded: 0,
      failed: 0,
      unknown: 0,
      inFlight: 0,
      refused: 0,
      wouldHave: [],
      ...counts,
      holds: { ...none, ...holds },
    });
    expect(report.tools).toEqual([
      tool('ZQbill', {}, { opened: 1, approved: 1 }),
      tool('ZQlook', { calls: 3, succeeded: 2, failed: 1 }),
      tool('ZQoff', { refused: 2 }),
      tool('ZQpay', { calls: 2, succeeded: 2, refused: 1 }),
      tool('ZQsend', { calls: 6, succeeded: 3, failed: 1, unknown: 2 }),
      tool(
        'ZQwipe',
        { calls: 1, succeeded: 1 },
        { opened: 4, used: 1, declined: 1, expired: 1, pending: 1 },
      ),
    ]);
    expect(report.wouldHave).toEqual([]);
    const tag = expect.stringMatching(/^[0-9a-f]{12}$/) as string;
    expect(report.limits).toEqual([
      {
        limit: 'ZQcredits',
        window: '24h',
        max: '100.00',
        unit: 'ZQunit',
        scopes: 2,
        busiest: [
          { scopeTag: tag, percent: 90 },
          { scopeTag: tag, percent: 10 },
        ],
      },
    ]);
    expect(report.open.map(({ what, id }) => [what, id])).toEqual([
      ['unknown-outcome', unknown],
      ['pending-hold', pending],
      ['limit', 'ZQcredits'],
    ]);
    expect(report.open[0]!.next).toContain(`mcpose-hold resolve ${unknown}`);
    expect(report.open[1]!.next).toContain(`mcpose-hold approve ${pending}`);
    expect(report.verify).toEqual({
      ok: true,
      text: expect.stringMatching(/^VERIFIED up to seq \d+, as far/) as string,
    });
  });

  it('says the same as text, and never whom a limit is for', async () => {
    const { unknown, pending } = await busyDay();
    const { code, stdout, stderr } = await run();
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    const lines = stdout.split('\n').map((line) => line.split(/ {2,}/));
    for (const row of [
      ['ZQsend', '6', '3', '1', '2', '0', '0'],
      ['ZQpay', '2', '2', '0', '0', '0', '1'],
      ['ZQwipe', '4', '1', '0', '1', '1', '0', '1'],
      ['ZQbill', '1', '0', '1', '0', '0', '0', '0'],
    ]) {
      expect(lines).toContainEqual(row);
    }
    expect(stdout).toMatch(/ZQcredits {2}100\.00 ZQunit in 24h {2}90% /);
    expect(stdout).toContain(unknown);
    expect(stdout).toContain(pending);
    expect(stdout).not.toMatch(/ZQcarol|ZQeve|ZQargument|ZQsecret/);
  });

  it('counts a call and what became of it in the period it began in', async () => {
    const bench = setup();
    await bench.call('ZQsend', { id: 1 });
    const held = holdIn(await bench.call('ZQwipe', { id: 1 }));
    bench.now += 10 * MINUTE;
    bench.approve(held);
    await bench.call('ZQwipe', { id: 1 });
    await bench.call('ZQsend', { id: 2 });
    bench.now += MINUTE;

    expect((await json('--since', '5m')).tools).toMatchObject([
      { tool: 'ZQsend', calls: 1, succeeded: 1 },
      { tool: 'ZQwipe', calls: 1, succeeded: 1, holds: { opened: 0, used: 0 } },
    ]);
    expect((await json('--since', '1h')).tools).toMatchObject([
      { tool: 'ZQsend', calls: 2 },
      { tool: 'ZQwipe', calls: 1, holds: { opened: 1, used: 1 } },
    ]);
  });

  it('tells in observe mode what each rule would have done', async () => {
    const bench = setup();
    bench.activate({ ...policy, mode: 'observe' });
    for (const id of [1, 2, 3]) await bench.call('ZQwipe', { id });
    await bench.call('ZQoff', {});
    await bench.call('ZQother', {});
    await bench.call('ZQother', {});
    await bench.call('ZQsend', {});
    await bench.call('ZQlook', {});
    for (const amount of [60, 60, 60]) {
      await bench.call('ZQpay', { customer: 'ZQcarol', amount });
    }

    const report = await json();
    expect(report.wouldHave).toEqual([
      {
        ruleId: 'defaults.undeclared',
        asked: 0,
        refused: 2,
        tools: ['ZQother'],
      },
      { ruleId: 'limits.ZQcredits', asked: 0, refused: 2, tools: ['ZQpay'] },
      { ruleId: 'tools.ZQoff', asked: 0, refused: 1, tools: ['ZQoff'] },
      { ruleId: 'tools.ZQwipe', asked: 3, refused: 0, tools: ['ZQwipe'] },
    ]);
    expect(report.tools).toContainEqual(
      expect.objectContaining({
        tool: 'ZQpay',
        calls: 3,
        refused: 0,
        wouldHave: [{ ruleId: 'limits.ZQcredits', asked: 0, refused: 2 }],
      }),
    );
    expect(report.limits).toMatchObject([{ busiest: [{ percent: 180 }] }]);
    expect((await run()).stdout).toMatch(/tools\.ZQwipe +3 +0 +ZQwipe\n/);
  });

  it('adds up one limit over policies with other decimals and windows', async () => {
    const bench = setup();
    await bench.call('ZQpay', { customer: 'a', amount: '0.01' });
    await bench.call('ZQpay', { customer: 'a', amount: '49.99' });
    bench.now += 2 * HOUR;
    const whole = {
      ...credits,
      quantity: { ...credits.quantity, decimals: 0 },
      max: '100',
    };
    const percent = async () => (await json()).limits;
    bench.activate({ ...policy, limits: { ZQcredits: whole } });
    await bench.call('ZQpay', { customer: 'a', amount: 25 });
    expect(await percent()).toMatchObject([{ busiest: [{ percent: 75 }] }]);
    bench.activate({
      ...policy,
      limits: { ZQcredits: { ...whole, window: '1h' } },
    });
    expect(await percent()).toMatchObject([{ busiest: [{ percent: 25 }] }]);
  });

  it('settles a call whose wrapper died, so that it is not overlooked', async () => {
    const bench = setup();
    void bench
      .newEngine()
      .call({ tool: 'ZQsend', arguments: {} }, () => new Promise(() => {}));
    expect((await json()).tools).toMatchObject([{ inFlight: 1, unknown: 0 }]);
    bench.now += HOUR;
    const { tools, open } = await json();
    expect(tools).toMatchObject([{ inFlight: 0, unknown: 1 }]);
    expect(open).toMatchObject([{ what: 'unknown-outcome' }]);
  });

  it('shows all but the limits while the policy file is being edited', async () => {
    const bench = setup();
    await bench.call('ZQsend', {});
    bench.file = { ...policy, note: 'edited' };
    expect(await json()).toMatchObject({
      tools: [{ tool: 'ZQsend', calls: 1 }],
      limits: { unavailable: expect.stringContaining('digest') as string },
    });
    expect((await run()).stdout).toContain('limits are not shown');
    expect(await run('--share')).toMatchObject({ code: 2, stdout: '' });
  });

  it('keeps a hostile tool name on its line, in both forms', async () => {
    const name = 'x\n\x1b[2J\u{202e}\x9b';
    const bench = setup();
    bench.activate({ ...policy, mode: 'observe' });
    await bench.call(name, {});
    const text = (await run()).stdout;
    const coded = (await run('--json')).stdout;
    expect(text + coded).not.toMatch(/[^\n -~]/);
    expect((JSON.parse(coded) as Json).tools).toMatchObject([{ tool: name }]);
  });

  it.each([
    [['--since', '5 minutes']],
    [['--since', '0s']],
    [['--share', '--json']],
    [['--share', '--since', '1h']],
    [['extra']],
  ])('takes no command line like report %j', async (args) => {
    expect(await run(...args)).toMatchObject({ code: 2, stdout: '' });
  });
});

describe('the run card', () => {
  it('has the right numbers, and nothing that somebody chose', async () => {
    await busyDay();
    const bench = setup();
    bench.now = T0 + 9 * 24 * HOUR;
    const { code, stdout, stderr } = await run('--share');
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    const [major, minor] = process.versions.node.split('.');
    const { seq } = bench.ledger.get('SELECT max(seq) AS seq FROM records')!;
    // The open hold, and the approval that nobody used, have expired by then.
    expect(stdout).toBe(`mcpose-hold run card v1
package ${version}, node ${major}.${minor}, ledger age 9 days, upstream real
mode enforce, tools declared 6 (5 change, 1 read), rules with ask 2, limits 1
calls 12 (9 changing), holds opened 5, approved 2 (2 separate-principal), declined 1, expired 3
refused 3, unknown open 1, resolved 1, settled by deadline 0
verify: VERIFIED up to seq ${seq as number}, as far as this file goes
`);
    expect(stdout).not.toMatch(/ZQ|dana/i);
    for (const own of [hostname(), userInfo().username, bench.stateDir]) {
      expect(stdout.split(/[\s,()]+/)).not.toContain(own);
    }
  });

  it.each([
    [[], 'none'],
    [['mcpose-hold-counting-upstream'], 'demo'],
    [['infra', undefined], 'real'],
    // Some of the calls were to the test upstream, and nobody can tell which.
    [['infra', 'mcpose-hold-counting-upstream', 'infra'], 'demo'],
  ])('after starts with %j says upstream %s', async (servers, word) => {
    for (const server of servers) setup().newEngine().start(server);
    expect((await run('--share')).stdout).toContain(`upstream ${word}\n`);
  });
});

it('opens no socket and asks for no name', async () => {
  const bench = setup();
  await bench.call('ZQsend', {});
  const used = vi.fn(() => {
    throw new Error('the network was used');
  });
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(used);
  vi.spyOn(net.Server.prototype, 'listen').mockImplementation(used);
  vi.spyOn(dgram, 'createSocket').mockImplementation(used);
  vi.spyOn(dns, 'lookup').mockImplementation(used);
  syncBuiltinESMExports();
  // The trap works, also for a request that is made in another way.
  await expect(fetch('http://127.0.0.1:45999')).rejects.toThrow();
  expect(used).toHaveBeenCalledOnce();

  for (const args of [[], ['--json'], ['--share']]) {
    expect((await run(...args)).code).toBe(0);
  }
  expect(used).toHaveBeenCalledOnce();
});

it('counts nothing in a trail that does not verify, and repeats nothing on its card', async () => {
  const bench = setup();
  await bench.call('ZQsend', {});
  await bench.call('ZQsend', {});
  const { body } = bench.ledger.get('SELECT body FROM records WHERE seq = 2')!;
  const change = (text: string) => {
    const db = new DatabaseSync(join(bench.stateDir, 'ledger.db'));
    db.prepare('UPDATE records SET body = ? WHERE seq = 2').run(text);
    db.close();
  };
  change((body as string).replace('"change"', '"read"'));
  try {
    const report = await run('--json');
    expect(report.code).toBe(1);
    expect(JSON.parse(report.stdout)).toMatchObject({
      verify: {
        ok: false,
        text: expect.stringMatching(/^FAILED at seq 2: /) as string,
      },
      tools: [],
      open: [{ what: 'trail' }],
    });
    const { code, stdout } = await run('--share');
    expect(code).toBe(1);
    expect(stdout.split('\n').slice(2)).toEqual([
      'verify: FAILED at seq 2',
      '',
    ]);
  } finally {
    change(body as string);
  }
});
