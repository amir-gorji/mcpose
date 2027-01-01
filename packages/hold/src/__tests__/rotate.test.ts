import { fork } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answerHold } from '../approval/answer.js';
import { Engine, type Observation, type Reply } from '../engine/engine.js';
import { openUnknowns } from '../engine/resolve.js';
import { createKeys, loadKeys } from '../keys.js';
import type { LedgerRecord } from '../ledger/format.js';
import {
  createLedger,
  type Ledger,
  LedgerBusy,
  lockName,
  openLedger,
} from '../ledger/store.js';
import { main } from '../main.js';
import { activatePolicy } from '../policy/activate.js';
import { parsePolicy } from '../policy/load.js';
import type { Policy } from '../policy/schema.js';
import {
  done,
  HOUR,
  holdIn,
  isDone,
  MINUTE,
  T0,
  textOf,
  timeout,
} from './engine.helpers.js';
import {
  checkTrail,
  compileSources,
  digestOf,
  digestShown,
} from './ledger.helpers.js';

const limit = {
  quantity: { count: true },
  scope: { identity: true },
  window: '24h',
  max: '5',
} as const;

const policy: Policy = {
  version: 1,
  mode: 'enforce',
  identity: 'ops-agent',
  upstream: 'infra',
  defaults: { holdWait: '0s', settleAfter: '0s' },
  tools: {
    look: { effect: 'read', decision: 'allow' },
    send: { effect: 'change', decision: 'allow' },
    other: { effect: 'change', decision: 'allow' },
    undo: { effect: 'change', decision: 'allow', recovery: true },
    pay: { effect: 'change', decision: 'allow', limits: ['payments'] },
  },
  limits: { payments: limit },
  approvers: { dana: { tokenSha256: digestOf('dana') } },
};

let dir: string;
const at = (name: string) => join(dir, name);

const keysNow = () => loadKeys({ stateDir: dir, env: {} });

function withLedger<T>(use: (ledger: Ledger) => T): T {
  const ledger = openLedger({ stateDir: dir, keys: keysNow() });
  try {
    return use(ledger);
  } finally {
    ledger.close();
  }
}

function activate(next: Policy): void {
  const text = JSON.stringify(next);
  writeFileSync(at('policy.json'), text);
  withLedger((ledger) => activatePolicy(parsePolicy(text), ledger, 'os:test'));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  dir = mkdtempSync(join(tmpdir(), 'mcpose-hold-rotate-'));
  createKeys(dir);
  createLedger({ stateDir: dir, keys: keysNow() }).close();
  activate(policy);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** One call through a wrapper of its own, which is gone afterwards. */
async function call(
  tool: string,
  args: unknown = {},
  seen: Observation = done,
): Promise<Reply> {
  const ledger = openLedger({ stateDir: dir, keys: keysNow() });
  const stop = vi.fn();
  const current = parsePolicy(readFileSync(at('policy.json'), 'utf8'));
  try {
    return await new Engine({
      policy: current,
      reload: () => current,
      tools: {
        has: () => true,
        definitionDigest: digestOf,
        description: () => undefined,
        listTools: () => Promise.resolve([]),
      },
      ledger,
      keys: keysNow(),
      packageVersion: '0.0.0',
      stop,
      diagnose: () => {},
    }).call({ tool, arguments: args }, () => Promise.resolve(seen));
  } finally {
    ledger.close();
    expect(stop).not.toHaveBeenCalled();
  }
}

/** A call whose wrapper was killed before the answer came. */
function abandon(tool: string): void {
  const ledger = openLedger({ stateDir: dir, keys: keysNow() });
  void new Engine({
    policy,
    reload: () => policy,
    tools: {
      has: () => true,
      definitionDigest: digestOf,
      description: () => undefined,
      listTools: () => Promise.resolve([]),
    },
    ledger,
    keys: keysNow(),
    packageVersion: '0.0.0',
    stop: () => {},
    diagnose: () => {},
  }).call({ tool, arguments: {} }, () => new Promise(() => {}));
  ledger.close();
}

async function approve(reply: Reply): Promise<void> {
  const holdId = holdIn(reply);
  const active = parsePolicy(readFileSync(at('policy.json'), 'utf8'));
  await Promise.resolve();
  withLedger((ledger) =>
    expect(
      answerHold(ledger, active, {
        holdId,
        decision: 'approve',
        approver: { channel: 'separate-principal', id: 'dana' },
        authorizationDigest: digestShown(ledger, holdId),
      }),
    ).toEqual({ recorded: true }),
  );
}

async function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  let stdout = '';
  let stderr = '';
  const code = await main(
    args,
    {
      stdout: (text) => (stdout += text),
      stderr: (text) => (stderr += text),
    },
    env,
  );
  return { code, stdout, stderr };
}

const rotate = (...more: string[]) =>
  run(['ledger', 'rotate', '--reason', 'test', ...more, '--state', dir]);

async function rotated(...more: string[]) {
  const result = await rotate(...more);
  expect(result).toMatchObject({ code: 0 });
  return result;
}

const records = () => withLedger((ledger) => [...ledger.read()]);
const previousNow = () =>
  records()[0]!.body['previous'] as Record<string, unknown>;
const carriedNow = () =>
  records()
    .filter(({ body }) => body['kind'] === 'carried')
    .map(({ body }) => body['tool']);
const files = (pattern: RegExp) =>
  readdirSync(dir)
    .filter((name) => pattern.test(name))
    .sort();
const replacedFiles = () => files(/^ledger\.db\.\d{8}T\d{9}Z$/);

/** Exports the current trail, or the one of a replaced file. */
async function exported(file?: string): Promise<string> {
  const from = file === undefined ? [] : ['--ledger', at(file)];
  const { code, stdout } = await run(['export', ...from, '--state', dir]);
  expect(code).toBe(0);
  return stdout;
}

/** Runs statements on the database, as another program would. */
function outside(sql: string, file = 'ledger.db'): void {
  const db = new DatabaseSync(at(file));
  db.exec(sql);
  db.close();
}

describe('a rotation', () => {
  it('keeps the old files, and links the new ledger to them', async () => {
    await call('send', { id: 1 });
    const before = records();
    const head = before.at(-1)!;
    const trail = await exported();
    const checkpoints = readFileSync(at('checkpoints.jsonl'), 'utf8');

    const { stdout, stderr } = await rotated();
    expect(stderr).toBe('');
    const suffix = '20270118T100000000Z';
    expect(files(/^(?:ledger\.db|checkpoints|\.)/)).toEqual([
      'checkpoints.jsonl',
      `checkpoints.jsonl.${suffix}`,
      'ledger.db',
      `ledger.db.${suffix}`,
    ]);
    expect(stdout).toContain(at(`ledger.db.${suffix}`));
    expect(stdout).toContain('the active policy stays active');
    expect(readFileSync(at(`checkpoints.jsonl.${suffix}`), 'utf8')).toBe(
      checkpoints,
    );
    expect(await exported(`ledger.db.${suffix}`)).toBe(trail);
    if (process.platform !== 'win32') {
      for (const name of files(/^(?:ledger|checkpoints)/)) {
        expect(statSync(at(name)).mode & 0o777).toBe(0o600);
      }
    }

    expect(previousNow()).toEqual({
      ledger: before[0]!.body['ledger'],
      seq: head.seq,
      h: head.h,
      operator: expect.stringMatching(/^os:/) as string,
      reason: 'test',
      limits: 'exhausted',
      complete: true,
      carried: 0,
      repeats: 'ask',
    });
    const keys = keysNow();
    checkTrail(records(), keys.publicKey, keys.subkey('chain'));
    expect(isDone(await call('look'))).toBe(true);
  });

  it('is shown by verify, which finds the link in the old trail', async () => {
    await call('send', { id: 1 });
    await rotated();
    const [old] = replacedFiles();
    writeFileSync(at('old.jsonl'), await exported(old));
    writeFileSync(at('new.jsonl'), await exported());
    const verify = (...more: string[]) =>
      run([
        'verify',
        at('new.jsonl'),
        '--public-key',
        at('keys/signing.pub'),
        ...more,
      ]);

    const alone = await verify();
    expect(alone.code).toBe(0);
    const { ledger, seq } = previousNow();
    expect(alone.stdout).toContain(
      `previous     ${ledger as string} up to seq ${seq as number}, limits used up at first, 0 unknown outcomes carried over\n`,
    );
    expect(alone.stdout).toMatch(/^replaced {5}by \S+, reason test$/m);
    expect(alone.stdout).toContain('link         not checked');
    const both = await verify('--previous', at('old.jsonl'));
    expect(both.code).toBe(0);
    expect(both.stdout).toMatch(/^link {9}ok /m);
    expect(both.stdout).not.toContain('after the link');

    const lines = readFileSync(at('old.jsonl'), 'utf8');
    const spoiled: [string, string][] = [
      ['', 'has 0 records'],
      [lines.split('\n').slice(0, -2).join('\n'), 'links to its seq'],
      [lines.replace('"tool":"send"', '"tool":"pay"'), 'not the one'],
      [readFileSync(at('new.jsonl'), 'utf8'), 'not the one'],
    ];
    for (const [text, message] of spoiled) {
      writeFileSync(at('bad.jsonl'), text);
      const result = await verify('--previous', at('bad.jsonl'));
      expect(result.code).toBe(1);
      expect(result.stdout).toContain(message);
    }
    // Written after the rotation, so nothing in the new trail vouches for it.
    writeFileSync(at('more.jsonl'), `${lines}{}\n`);
    expect((await verify('--previous', at('more.jsonl'))).stdout).toContain(
      '1 line of the previous trail after the link',
    );

    // The old trail links to nothing.
    const wrong = await run([
      'verify',
      at('old.jsonl'),
      '--public-key',
      at('keys/signing.pub'),
      '--previous',
      at('new.jsonl'),
    ]);
    expect(wrong.code).toBe(1);
    expect(wrong.stdout).toContain('did not replace another one');
  });

  it.each([
    [['ledger']],
    [['ledger', 'rotate']],
    [['ledger', 'rotate', '--reason', ' ']],
    [['ledger', 'rotate', '--reason', 'x'.repeat(257)]],
    [['ledger', 'rotate', 'now', '--reason', 'x']],
  ])('does not start with %j', async (args) => {
    expect(await run([...args, '--state', dir])).toMatchObject({ code: 2 });
    expect(replacedFiles()).toEqual([]);
  });
});

describe('what an agent gains from a rotation', () => {
  it('is no room under a limit, until the window has passed once', async () => {
    await call('pay', { n: 0 });
    await rotated();
    wait(24 * HOUR - 1);
    const reply = textOf(await call('pay', { n: 1 }));
    expect(reply).toContain('refused by a limit (rule limits.payments)');
    const report = await run(['report', '--state', dir]);
    expect(report.stdout).toMatch(/payments +5 calls in 24h +used up\n/);
    expect(report.stdout).toContain('payments counts as used up until');
    wait(1);
    expect(isDone(await call('pay', { n: 1 }))).toBe(true);
  });

  it('is no room either when the limit only asks, and somebody says yes', async () => {
    const asking = { ...limit, askAbove: '0' };
    activate({ ...policy, limits: { payments: asking } });
    await rotated();
    wait(HOUR);
    expect(textOf(await call('pay'))).toContain('limits.payments');
    expect(textOf(await call('pay'))).not.toContain('H-');
  });

  it('is room only when the operator says so, which the trail shows', async () => {
    for (const n of [1, 2, 3, 4, 5]) await call('pay', { n });
    expect(textOf(await call('pay', { n: 6 }))).toContain('limits.payments');
    await rotated('--reset-limits');
    wait(10 * MINUTE);
    expect(isDone(await call('pay', { n: 6 }))).toBe(true);
    expect(previousNow()).toMatchObject({ limits: 'reset' });
    writeFileSync(at('new.jsonl'), await exported());
    const { stdout } = await run([
      'verify',
      at('new.jsonl'),
      '--public-key',
      at('keys/signing.pub'),
    ]);
    expect(stdout).toContain('limits reset to zero');
  });

  it('is no second call in place of a repeat', async () => {
    await call('send', { id: 1 });
    await rotated('--reset-limits');
    for (const [tool, args] of [
      ['send', { id: 1 }],
      ['other', { id: 2 }],
      ['pay', {}],
    ] as const) {
      expect(textOf(await call(tool, args))).toContain('held for approval');
    }
    for (const tool of ['look', 'undo']) {
      expect(isDone(await call(tool))).toBe(true);
    }
    await approve(await call('send', { id: 1 }));
    expect(isDone(await call('send', { id: 1 }))).toBe(true);
    wait(10 * MINUTE);
    expect(isDone(await call('other', { id: 2 }))).toBe(true);
  });

  it('is no end of an unknown outcome, however often it is done', async () => {
    await call('send', { id: 1 }, timeout);
    await call('other', { id: 1 });
    wait(MINUTE);
    const since = T0;
    const { stdout } = await rotated();
    expect(stdout).toContain('unknown outcomes carried over: 1');
    wait(MINUTE);
    await rotated('--reset-limits');
    expect(previousNow()).toMatchObject({ carried: 1 });
    wait(99 * 24 * HOUR);
    expect(textOf(await call('send', { id: 2 }))).toContain('held');
    expect(isDone(await call('other', { id: 2 }))).toBe(true);

    const [open] = withLedger((ledger) => openUnknowns(ledger, Date.now()));
    expect(open).toMatchObject({ tool: 'send', since, detail: 'timeout' });
    const resolve = ['resolve', open!.actionId, '--failed', '--note', 'x'];
    expect(await run([...resolve, '--state', dir])).toMatchObject({ code: 0 });
    expect(isDone(await call('send', { id: 3 }))).toBe(true);
    await rotated();
    expect(carriedNow()).toEqual([]);
  });

  it('is no end of a call whose wrapper died', async () => {
    abandon('send');
    await rotated();
    expect(carriedNow()).toEqual(['send']);
    wait(HOUR);
    expect(textOf(await call('send', { id: 2 }))).toContain('held');
    expect(records()[1]!.body).toMatchObject({ detail: 'ledger-replaced' });
  });

  it('is no approval that is still good', async () => {
    const { limits: _, ...rest } = policy;
    activate({
      ...rest,
      tools: { send: { effect: 'change', decision: 'ask' } },
    });
    await approve(await call('send', { id: 1 }));
    await rotated();
    expect(textOf(await call('send', { id: 1 }))).toContain('held');
  });

  it('is no other policy', async () => {
    writeFileSync(
      at('policy.json'),
      JSON.stringify({ ...policy, mode: 'observe' }),
    );
    await rotated();
    await expect(call('send')).resolves.toMatchObject({
      result: { isError: true },
    });
  });
});

/** Three sealed calls, and then one with an unknown outcome and some more. */
async function longTrail(): Promise<LedgerRecord[]> {
  for (const id of [1, 2, 3]) await call('other', { id });
  await call('send', { id: 4 }, timeout);
  for (const id of [5, 6, 7]) await call('other', { id });
  return records();
}
const seqOf = (trail: LedgerRecord[], kind: string, outcome: string) =>
  trail.find(
    ({ body }) => body['kind'] === kind && body['outcome'] === outcome,
  )!.seq;

describe('a damaged ledger', () => {
  it('is replaced, with a link to the last record that verifies', async () => {
    for (let id = 0; id < 60; id++) await call('other', { id });
    await call('send', { id: 0 }, timeout);
    const before = records();
    // Overwrites one page of the records in the middle of the file.
    const bytes = readFileSync(at('ledger.db'));
    const middle = before[60]!.h;
    const page = Math.floor(bytes.indexOf(middle) / 4096) * 4096;
    bytes.fill(0xff, page, page + 4096);
    writeFileSync(at('ledger.db'), bytes);
    expect(() => records()).toThrow(/ledger rotate/);

    const { stdout, stderr } = await rotated();
    const { seq, h, complete } = previousNow();
    expect(complete).toBe(false);
    expect(seq).toBeGreaterThan(20);
    expect(seq).toBeLessThan(60);
    expect(before[seq as number]).toMatchObject({ h });
    expect(before[seq as number]!.seal).toBeDefined();
    expect(stderr).toContain(`does not verify after seq ${seq as number}`);
    // The policy of the lost part may have been another one.
    expect(stdout).toContain('no policy is active');
    expect(carriedNow()).toContain('send');
    // Calls that ended on the lost page count as open, and no others do.
    expect(carriedNow().length).toBeLessThan(12);

    const [old] = replacedFiles();
    expect(readFileSync(at(old!)).includes(middle)).toBe(false);
    const trail = await exported(old);
    expect(trail.trimEnd().split('\n')).toHaveLength((seq as number) + 1);
    writeFileSync(at('old.jsonl'), trail);
    writeFileSync(at('new.jsonl'), await exported());
    const { code, stdout: verified } = await run([
      'verify',
      at('new.jsonl'),
      '--public-key',
      at('keys/signing.pub'),
      '--previous',
      at('old.jsonl'),
    ]);
    expect(code).toBe(0);
    expect(verified).toContain('did not verify to its end');
    expect(
      await run([
        'verify',
        at('old.jsonl'),
        '--public-key',
        at('keys/signing.pub'),
        '--expect-head',
        h as string,
      ]),
    ).toMatchObject({ code: 0 });
  });

  it('does not lose an unknown outcome that somebody rewrote', async () => {
    const trail = await longTrail();
    const seq = seqOf(trail, 'outcome', 'unknown');
    outside(
      `UPDATE records SET body = json_remove(json_set(body, '$.outcome', 'succeeded'), '$.detail') WHERE seq = ${seq};
       UPDATE actions SET state = 'succeeded', detail = NULL`,
    );
    await rotated();
    expect(previousNow()).toMatchObject({ seq: seq - 1, complete: false });
    expect(carriedNow()).toEqual(['send']);
  });

  it('does not lose one that somebody rewrote with matching hashes', async () => {
    const trail = await longTrail();
    const from = seqOf(trail, 'outcome', 'unknown');
    const { chainHash } = await import('../ledger/format.js');
    const db = new DatabaseSync(at('ledger.db'));
    let prev = trail[from - 1]!.h;
    for (const { seq, body } of trail.slice(from)) {
      const { detail, ...rest } = body;
      const next =
        seq === from
          ? { ...rest, outcome: 'succeeded' }
          : { ...rest, ...(detail !== undefined && { detail }) };
      prev = chainHash(prev, next);
      db.prepare('UPDATE records SET body = json(?), h = ? WHERE seq = ?').run(
        JSON.stringify(next),
        prev,
        seq,
      );
    }
    db.exec("UPDATE actions SET state = 'succeeded'");
    db.close();
    await rotated();
    expect(carriedNow()).toContain('send');
  });

  it('does not lose one whose records are gone, while the state has it', async () => {
    const trail = await longTrail();
    const seq = seqOf(trail, 'outcome', 'unknown');
    outside(`DELETE FROM records WHERE seq IN (${seq - 1}, ${seq})`);
    await rotated();
    expect(previousNow()).toMatchObject({ complete: false });
    expect(carriedNow()).toEqual(['send']);
  });

  it.each([
    [
      'lost its newest records',
      () => outside('DELETE FROM records WHERE seq > 2; DELETE FROM actions'),
    ],
    ['is an older copy', () => renameSync(at('older.db'), at('ledger.db'))],
  ])('is not called complete when it %s', async (_, damage) => {
    copyFileSync(at('ledger.db'), at('older.db'));
    await longTrail();
    damage();
    const { stderr } = await rotated();
    expect(stderr).toContain('does not verify after seq');
    expect(previousNow()).toMatchObject({ complete: false });
  });

  it('is not called complete when its last record was sealed again', async () => {
    await call('other', { id: 1 });
    const { seq, body } = records().at(-1)!;
    const { h: prev } = records().at(-2)!;
    const { chainHash, sealPreimage } = await import('../ledger/format.js');
    const next = { ...body, settledBy: 'w-other' };
    const h = chainHash(prev, next);
    const seal = keysNow().seal(sealPreimage(body['ledger'] as string, seq, h));
    const db = new DatabaseSync(at('ledger.db'));
    db.prepare(
      'UPDATE records SET body = json(?), h = ?, seal = ? WHERE seq = ?',
    ).run(JSON.stringify(next), h, seal, seq);
    db.close();
    // Only the checkpoint file remembers the record that was there.
    await rotated();
    expect(previousNow()).toMatchObject({ seq, h, complete: false });
  });

  it.each([
    ['is no database', () => writeFileSync(at('ledger.db'), 'x'.repeat(5000))],
    ['is gone', () => rmSync(at('ledger.db'))],
    [
      'has no readable schema',
      () => {
        const bytes = readFileSync(at('ledger.db'));
        bytes.fill(0xff, 100, 4096);
        writeFileSync(at('ledger.db'), bytes);
      },
    ],
    [
      'lost its first record',
      () => outside('DELETE FROM records WHERE seq = 0'),
    ],
  ])('links to the newest checkpoint when it %s', async (_, damage) => {
    await call('send', { id: 1 }, timeout);
    const head = records().at(-1)!;
    damage();
    await rotated();
    expect(previousNow()).toMatchObject({
      seq: head.seq,
      h: head.h,
      complete: false,
    });
    activate(policy);
    expect(textOf(await call('pay'))).toContain('limits.payments');
  });

  it('is left alone when nothing in it verifies', async () => {
    writeFileSync(at('ledger.db'), 'x'.repeat(5000));
    rmSync(at('checkpoints.jsonl'));
    const names = readdirSync(dir).sort();
    expect(await rotate()).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('nothing of the old ledger') as string,
    });
    expect(readdirSync(dir).sort()).toEqual(names);
  });
});

describe('a process that still has the old ledger', () => {
  it('prevents the rotation, and can go on', async () => {
    const ledger = openLedger({ stateDir: dir, keys: keysNow() });
    const before = records();
    const names = readdirSync(dir).sort();
    try {
      expect(await rotate()).toMatchObject({
        code: 1,
        stderr: expect.stringContaining('Stop every wrapper') as string,
      });
      expect(readdirSync(dir).sort()).toEqual(names);
      ledger.transaction((tx) =>
        tx.append({
          kind: 'policy',
          policyDigest: digestOf('x'),
          activatedBy: 'os:x',
        }),
      );
      expect(records()).toHaveLength(before.length + 1);
    } finally {
      ledger.close();
    }
    await rotated();
  });

  it('prevents it also when the file cannot be read', async () => {
    const ledger = openLedger({ stateDir: dir, keys: keysNow() });
    const fd = openSync(at('ledger.db'), 'r+');
    writeSync(fd, 'x'.repeat(4096), 0);
    closeSync(fd);
    expect(await rotate()).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('Stop every wrapper') as string,
    });
    expect(replacedFiles()).toEqual([]);
    ledger.close();
    await rotated();
  });

  it('does not count when a crash left its files behind', async () => {
    writeFileSync(at('ledger.db'), 'x'.repeat(5000));
    writeFileSync(at('ledger.db-shm'), '');
    writeFileSync(at('ledger.db-wal'), 'log');
    await rotated();
    expect(existsSync(at('ledger.db-wal'))).toBe(false);
    expect(records()).toHaveLength(1);
  });

  it('cannot open it while another file gets its name', async () => {
    const name = lockName(dir, 'alone');
    const keys = keysNow();
    expect(() =>
      openLedger({ stateDir: dir, keys, busyTimeoutMs: 20 }),
    ).toThrow(LedgerBusy);
    name.close();
    const opening = lockName(dir, 'shared');
    openLedger({ stateDir: dir, keys, busyTimeoutMs: 20 }).close();
    opening.close();
    await rotated();
  });
});

describe('new keys', () => {
  it('are made on request, and the old ones are kept', async () => {
    await call('send', { id: 1 }, timeout);
    const old = keysNow();
    const secret = readFileSync(at('keys/secret.key'));
    await rotated('--new-keys');
    const next = keysNow();
    expect(next.publicKeyFingerprint()).not.toBe(old.publicKeyFingerprint());
    expect(next.keyId()).not.toBe(old.keyId());
    expect(records()[0]!.body['publicKeyFingerprint']).toBe(
      next.publicKeyFingerprint(),
    );
    const [file] = replacedFiles();
    const [kept] = files(/^keys\./);
    expect(readFileSync(at(`${kept}/secret.key`))).toEqual(secret);
    writeFileSync(at('old.jsonl'), await exported(file));
    expect(
      await run(['verify', at('old.jsonl'), '--public-key', at(`${file}.pub`)]),
    ).toMatchObject({ code: 0 });
    expect(carriedNow()).toEqual(['send']);
    wait(HOUR);
    expect(textOf(await call('send', { id: 9 }))).toContain('held');
    await rotated();
    expect(previousNow()).toMatchObject({ complete: true });
  });

  it('are not made while the environment names others', async () => {
    const args = ['ledger', 'rotate', '--reason', 'x', '--new-keys'];
    const env = { MCPOSE_HOLD_SECRET_FILE: at('keys/secret.key') };
    expect(await run([...args, '--state', dir], env)).toMatchObject({
      code: 2,
      stderr: expect.stringContaining('rotate without --new-keys') as string,
    });
    expect(replacedFiles()).toEqual([]);
  });

  it('can be put there by hand, beside the old public key', async () => {
    const { ledger } = records()[0]!.body;
    renameSync(at('keys'), at('elsewhere'));
    createKeys(dir);
    expect(() => records()).toThrow(/other keys/);
    expect(await rotate()).toMatchObject({ code: 1 });
    copyFileSync(at('elsewhere/signing.pub'), at('old.pub'));
    await rotated();
    expect(previousNow()).toMatchObject({ ledger, complete: true });
  });
});

const inProcesses = { timeout: 120_000, tags: ['processes'] };
describe('a rotation that is cut short', inProcesses, () => {
  let script: string;

  beforeEach(() => {
    vi.useRealTimers();
    mkdirSync(at('js'));
    compileSources(at('js/dist'));
    copyFileSync(
      join(import.meta.dirname, '../../package.json'),
      at('js/package.json'),
    );
    symlinkSync(
      join(import.meta.dirname, '../../node_modules'),
      at('js/node_modules'),
    );
    script = at('js/cut.js');
    // Usage: cut.js <how> <n> <command...>. The step number n that changes a
    // name in the state directory fails, or the process dies right before it.
    writeFileSync(
      script,
      `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const [how, n, ...args] = process.argv.slice(2);
let step = 0;
let isCut = false;
for (const name of ['linkSync', 'renameSync', 'unlinkSync']) {
  const original = fs[name];
  fs[name] = (...paths) => {
    // Node.js 22 removes the files of a directory with unlinkSync.
    const isCleanup = name === 'unlinkSync' && paths[0].includes('.rotate-');
    if (!isCut && !isCleanup && step++ === Number(n)) {
      isCut = true;
      if (how === 'die') process.kill(process.pid, 'SIGKILL');
      throw Object.assign(new Error('cut'), { code: 'EIO', syscall: 'x' });
    }
    return original(...paths);
  };
}
syncBuiltinESMExports();
const { main } = await import('./dist/main.js');
const write = (stream) => (text) => void stream.write(text);
process.exitCode = await main(
  args,
  { stdout: write(process.stdout), stderr: write(process.stderr) },
  {},
);
if (!isCut) process.exitCode = 99;
`,
    );
  });

  const cut = (how: 'die' | 'fail', n: number, args: string[]) =>
    new Promise<number | string | null>((resolve) => {
      fork(script, [how, String(n), ...args], {
        stdio: 'ignore',
        execArgv: [],
      }).once('exit', (code, signal) => resolve(signal ?? code));
    });

  /** All trails of the directory, each verified, by the id of the ledger. */
  async function allTrails(): Promise<Map<unknown, string>> {
    const trails = new Map<unknown, string>();
    for (const file of [undefined, ...replacedFiles()]) {
      const text = await exported(file);
      const first = JSON.parse(text.split('\n')[0]!) as LedgerRecord;
      trails.set(first.body['ledger'], text);
    }
    return trails;
  }

  it.each([
    ['die', []],
    ['die', ['--new-keys']],
    ['fail', []],
    ['fail', ['--new-keys']],
  ] as const)(
    'by a step that lets it %s, with %j, goes on with the same command',
    async (how, more) => {
      await call('send', { id: 1 }, timeout);
      const args = ['ledger', 'rotate', '--reason', 'x', ...more];
      args.push('--state', dir);
      const pristine = at('pristine');
      mkdirSync(pristine);
      const setUp = [
        'ledger.db',
        'ledger.lock',
        'checkpoints.jsonl',
        'policy.json',
        'keys',
      ];
      for (const name of setUp) {
        cpSync(at(name), join(pristine, name), { recursive: true });
      }
      const { ledger } = records()[0]!.body;
      const trail = await exported();
      const keep = new Set(['js', 'pristine']);

      let n = 0;
      for (; ; n++) {
        for (const name of readdirSync(dir)) {
          if (!keep.has(name)) rmSync(at(name), { recursive: true });
        }
        cpSync(pristine, dir, { recursive: true });
        const end = await cut(how, n, args);
        if (end === 99) break;
        expect(how === 'die' ? ['SIGKILL'] : [1, 2]).toContain(end);
        if (how === 'fail') {
          // Everything is as it was, and the old ledger can be used.
          expect(readdirSync(dir).sort()).toEqual([...setUp, ...keep].sort());
          expect(await exported()).toBe(trail);
        }
        expect(await run(args)).toMatchObject({ code: 0 });
        expect(previousNow(), `step ${n}`).toMatchObject({
          ledger,
          complete: true,
          carried: 1,
        });
        expect((await allTrails()).get(ledger)).toBe(trail);
      }
      expect(n).toBeGreaterThan(more.length === 0 ? 3 : 7);
    },
  );

  it('by other processes never loses or doubles a record', async () => {
    const worker = at('js/worker.js');
    // Opens the ledger again and again, and says what it has recorded.
    writeFileSync(
      worker,
      `import { loadKeys } from './dist/keys.js';
import { openLedger } from './dist/ledger/store.js';
const [stateDir] = process.argv.slice(2);
let over = false;
process.on('message', () => (over = true));
for (let i = 0; !over; i++) {
  const writer = process.pid + '-' + i;
  try {
    const keys = loadKeys({ stateDir, env: {} });
    const ledger = openLedger({ stateDir, keys, busyTimeoutMs: 200 });
    try {
      for (const part of ['a', 'b']) {
        ledger.transaction((tx) =>
          tx.append({ kind: 'start', mode: 'observe', writer: writer + part, packageVersion: '0', upstream: 'x' }));
        process.send(writer + part);
      }
    } finally {
      ledger.close();
    }
  } catch (error) {
    if (!/^(LedgerError|LedgerBusy)$/.test(error.name)) process.send('! ' + error.stack);
  }
  await new Promise((done) => setTimeout(done, Math.random() * 30));
}
process.disconnect();
`,
    );
    const said: string[] = [];
    const workers = [1, 2, 3].map(() => {
      const child = fork(worker, [dir], { execArgv: [] });
      child.on('message', (text) => said.push(text as string));
      const gone = new Promise((resolve) => child.once('close', resolve));
      return { child, gone };
    });
    let rotations = 0;
    const start = performance.now();
    while (rotations < 12 && performance.now() - start < 40_000) {
      const { code } = await rotate();
      if (code === 0) rotations++;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    for (const { child } of workers) child.send('stop');
    await Promise.all(workers.map(({ gone }) => gone));

    expect(said.filter((text) => text.startsWith('!'))).toEqual([]);
    expect(rotations).toBeGreaterThan(0);
    const found = [...(await allTrails()).values()].flatMap((trail) =>
      trail
        .trimEnd()
        .split('\n')
        .map((line) => (JSON.parse(line) as LedgerRecord).body)
        .filter(({ kind }) => kind === 'start')
        .map(({ writer }) => writer as string),
    );
    expect(found.length).toBeGreaterThan(10);
    expect(found.sort()).toEqual(said.sort());
  });
});
