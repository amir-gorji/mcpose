import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from 'node:crypto';
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type LedgerRecord,
  type TrailReport,
  verifyTrail,
  type VerifyOptions,
} from '../index.js';
import type { Keys } from '../keys.js';
import type { RecordInput } from '../ledger/format.js';
import { createLedger, type Ledger } from '../ledger/store.js';
import { main } from '../main.js';
import { printable } from '../verify.js';
import {
  canonical,
  deriveSubkey,
  hmacHex,
  hPreimage,
  independentCheck,
  keyIdOf,
  mPreimage,
  sealPreimage,
  sha256Hex,
} from './independent-check.js';
import { newKeys, samples } from './ledger.helpers.js';

const vectors = JSON.parse(
  readFileSync(join(import.meta.dirname, 't1-vectors.json'), 'utf8'),
) as {
  hmacRoot: string;
  ed25519Seed: string;
  spki: string;
  records: {
    seq: number;
    body: string;
    h: string;
    m: string;
    seal?: string;
    preimages: { h: string; m: string; seal?: string };
  }[];
};
type Body = Record<string, unknown>;

const secret = Buffer.from(vectors.hmacRoot, 'hex');
const publicKey = createPublicKey(vectors.spki);
const privateKey = createPrivateKey({
  // The fixed PKCS8 prefix of an Ed25519 seed.
  key: Buffer.from(
    `302e020100300506032b657004220420${vectors.ed25519Seed}`,
    'hex',
  ),
  format: 'der',
  type: 'pkcs8',
});
const vectorLines = vectors.records.map(({ seq, body, h, m, seal }) =>
  canonical({ seq, body: JSON.parse(body) as Body, h, m, seal }),
);
const genesis = JSON.parse(vectors.records[0]!.body) as Body;
const { ledger } = genesis as { ledger: string };

const sealOf = (seq: number, h: string) =>
  sign(null, Buffer.from(sealPreimage(ledger, seq, h)), privateKey).toString(
    'base64',
  );

/** Chains and seals any bodies with the real keys, as a faulty writer could. */
function signed(bodies: Body[]): string[] {
  let prevH = '';
  let prevM = '';
  return bodies.map((given, seq) => {
    const body = { v: 1, at: genesis['at'], ledger, ...given, seq };
    const h = sha256Hex(hPreimage(prevH, body));
    const m = hmacHex(deriveSubkey(secret, 'chain'), mPreimage(prevM, body));
    prevH = h;
    prevM = m;
    return canonical({ seq, body, h, m, seal: sealOf(seq, h) });
  });
}

const parse = (line: string) => JSON.parse(line) as LedgerRecord;
const change = (line: string, members: object) =>
  canonical({ ...(JSON.parse(line) as object), ...members });
const checkpointOf = (line: string) => {
  const { seq, h, seal, body } = parse(line);
  return canonical({ ledger: body['ledger'], seq, h, seal, at: body['at'] });
};

async function reportOf(
  lines: Iterable<string>,
  options: Partial<VerifyOptions> = {},
): Promise<TrailReport> {
  const result = await verifyTrail(lines, { publicKey, ...options });
  if (!result.ok) throw new Error(JSON.stringify(result.failure));
  return result.report;
}

async function failureOf(
  lines: Iterable<string | null>,
  options: Partial<VerifyOptions> = {},
) {
  const result = await verifyTrail(lines, { publicKey, ...options });
  if (result.ok) throw new Error('expected the trail to fail');
  return result.failure;
}

describe('the test vectors', () => {
  it('pin h, m, the seal, the key id and every preimage', () => {
    expect(genesis['keyId']).toBe(keyIdOf(secret));
    let prevH = '';
    let prevM = '';
    for (const { seq, body, h, m, seal, preimages } of vectors.records) {
      const parsed = JSON.parse(body) as Body;
      expect(hPreimage(prevH, parsed)).toBe(preimages.h);
      expect(mPreimage(prevM, parsed)).toBe(preimages.m);
      expect(sha256Hex(preimages.h)).toBe(h);
      expect(hmacHex(deriveSubkey(secret, 'chain'), preimages.m)).toBe(m);
      if (seal !== undefined) {
        expect(sealPreimage(ledger, seq, h)).toBe(preimages.seal);
        expect(sealOf(seq, h)).toBe(seal);
      }
      prevH = h;
      prevM = m;
    }
  });

  it('verify here and in the independent check', async () => {
    expect(
      independentCheck(vectorLines.join('\n'), {
        publicKey: vectors.spki,
        secret,
      }),
    ).toEqual({ ok: true, seq: 2, reason: '' });
    expect(await reportOf(vectorLines, { secret })).toMatchObject({
      ledger,
      records: 3,
      seals: 2,
      lastSeq: 2,
      keyedChainChecked: true,
    });
  });

  it('fail at the same record in both for each changed character', async () => {
    for (const [index, line] of vectorLines.entries()) {
      for (let at = 0; at < line.length; at++) {
        const other = line[at] === '0' ? '1' : '0';
        const lines = [...vectorLines];
        lines[index] = line.slice(0, at) + other + line.slice(at + 1);
        const failure = await failureOf(lines, { secret });
        expect(failure.seq, `record ${index}, character ${at}`).toBe(index);
        expect(
          independentCheck(lines.join('\n'), {
            publicKey: vectors.spki,
            secret,
          }),
        ).toMatchObject({ ok: false, seq: index });
      }
    }
  }, 60_000);
});

describe('a file from someone without the keys', () => {
  const [first, second, third] = vectorLines as [string, string, string];
  const respell = (seq: string) => second.replace('"seq":1,"v"', `${seq},"v"`);

  it.each<[string, (string | null)[], string, number | undefined]>([
    ['is empty', [], 'truncated', undefined],
    ['ends inside a commit', [first], 'truncated', 0],
    ['ends inside a line', [first, second.slice(0, 80)], 'malformed', 1],
    ['has a blank line', [first, '', second], 'malformed', 1],
    ['has an unreadable line', [first, null, second], 'malformed', 1],
    ['lost its first record', [second, third], 'sequence', 0],
    ['lost a record', [first, third], 'sequence', 1],
    [
      'lost a record and was renumbered',
      [first, change(third, { seq: 1 })],
      'sequence',
      1,
    ],
    ['repeats a record', [first, second, second, third], 'sequence', 2],
    ['is out of order', [first, third, second], 'sequence', 1],
    [
      'repeats a key',
      [first.replace('{', '{"seq":0,'), second],
      'malformed',
      0,
    ],
    [
      'repeats a key in a body',
      [first, second.replace('{"body":{', '{"body":{"kind":"start",')],
      'malformed',
      1,
    ],
    ['has a space', [first, `${second} `], 'malformed', 1],
    ['has a carriage return', [first, `${second}\r`], 'malformed', 1],
    ['has a byte order mark', [`\u{feff}${first}`, second], 'malformed', 0],
    ['has an infinite number', [first, respell('"seq":1e999')], 'malformed', 1],
    [
      'has a number that loses digits',
      [first, respell('"seq":10000000000000000001')],
      'malformed',
      1,
    ],
    ['has a respelled number', [first, respell('"seq":1.0')], 'malformed', 1],
    [
      'has a member that nothing covers',
      [first, change(second, { note: 'x' })],
      'malformed',
      1,
    ],
    ['has no body', [first, change(second, { body: null })], 'malformed', 1],
    [
      'is nested too deeply',
      [first, '['.repeat(200_000) + ']'.repeat(200_000)],
      'malformed',
      1,
    ],
    [
      'has the seal of another record',
      [first, change(second, { seal: parse(third).seal })],
      'seal',
      1,
    ],
    ['has a short seal', [first, change(second, { seal: 'AAAA' })], 'seal', 1],
    ['has an empty seal', [first, change(second, { seal: '' })], 'seal', 1],
  ])('fails when it %s', async (_, lines, kind, seq) => {
    const failure = await failureOf(lines);
    expect(failure.kind).toBe(kind);
    expect(failure.seq).toBe(seq);
  });

  it('fails on a respelled seal with the same bytes', async () => {
    const seal = parse(second).seal!;
    // Four bits of the last character before the padding are not used.
    const last = seal.at(-3)!;
    const next = String.fromCharCode(last.charCodeAt(0) + 1);
    const respelled = `${seal.slice(0, -3)}${next}==`;
    expect(Buffer.from(respelled, 'base64')).toEqual(
      Buffer.from(seal, 'base64'),
    );
    expect(
      await failureOf([first, change(second, { seal: respelled })]),
    ).toMatchObject({ kind: 'seal', seq: 1 });
  });

  it('reads no further than the first mismatch', async () => {
    let read = 0;
    const endless = (function* () {
      for (;;) {
        read++;
        yield 'x';
      }
    })();
    expect((await failureOf(endless)).seq).toBe(0);
    expect(read).toBe(1);
  });

  it('fails with another public key or another secret', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'mcpose-hold-other-'));
    try {
      const other = newKeys(stateDir);
      expect(
        await failureOf(vectorLines, { publicKey: other.publicKey }),
      ).toMatchObject({ kind: 'public-key', seq: 0 });
      expect(
        await failureOf(vectorLines, { secret: Buffer.alloc(32, 7) }),
      ).toMatchObject({ kind: 'secret', seq: 0 });
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('finds a changed m with the secret, and else says it did not look', async () => {
    const lines = [first, second, change(third, { m: 'a'.repeat(64) })];
    expect(await failureOf(lines, { secret })).toMatchObject({
      kind: 'keyed-chain',
      seq: 2,
    });
    expect((await reportOf(lines)).keyedChainChecked).toBe(false);
  });

  it('refuses options that would weaken the check unseen', async () => {
    const { h } = vectors.records[2]!;
    for (const [options, message] of [
      [{ publicKey: privateKey }, 'an Ed25519 public key'],
      [generateKeyPairSync('x25519'), 'an Ed25519 public key'],
      [{ publicKey, secret: new Uint8Array(31) }, 'at least 32 bytes'],
      [{ publicKey, expectedHead: 'ABC' }, '64 lowercase hex'],
      [{ publicKey, expectedHead: `${h}0` }, '64 lowercase hex'],
      [{ publicKey, expectedHead: `0${h}` }, '64 lowercase hex'],
    ] as const) {
      const verified = verifyTrail(vectorLines, options);
      await expect(verified).rejects.toThrow(TypeError);
      await expect(verified).rejects.toThrow(message);
    }
  });
});

describe('a trail that its writer sealed', () => {
  const policy: Body = { ...samples.policy };

  it.each<[string, Body[], string, number]>([
    ['another first record', [policy], 'format', 0],
    ['an unknown format', [{ ...genesis, format: 't2' }], 'format', 0],
    ['a malformed genesis', [{ ...genesis, ledger: 'x' }], 'format', 0],
    ['a second genesis record', [genesis, genesis], 'format', 1],
    ['an unknown version', [genesis, { ...policy, v: 2 }], 'format', 1],
    [
      'a record of another ledger',
      [genesis, { ...policy, ledger: '0'.repeat(32) }],
      'ledger',
      1,
    ],
    ['an unknown kind', [genesis, { kind: 'pause' }], 'unknown-kind', 1],
    [
      'a kind named like a built-in',
      [genesis, { kind: 'constructor' }],
      'unknown-kind',
      1,
    ],
    [
      'a missing field',
      [genesis, { kind: 'policy', policyDigest: 'a'.repeat(64) }],
      'format',
      1,
    ],
    [
      'a value outside a closed set',
      [genesis, { ...samples.intent, effect: 'maybe' }],
      'format',
      1,
    ],
    [
      'an unknown outcome without a detail',
      [genesis, { ...samples.outcome, detail: undefined }],
      'format',
      1,
    ],
  ])('fails on %s', async (_, bodies, kind, seq) => {
    expect(await failureOf(signed(bodies))).toMatchObject({ kind, seq });
  });

  it('counts an unknown kind when told to tolerate it', async () => {
    const lines = signed([genesis, { kind: 'pause' }, { kind: 'pause' }]);
    const report = await reportOf(lines, { allowUnknownKinds: true });
    expect(report.unknownKinds).toEqual({ pause: 2 });
  });

  it('lists a field that it does not know', async () => {
    const lines = signed([genesis, { ...policy, ticket: 'T-1' }]);
    expect((await reportOf(lines)).unknownFields).toEqual(['ticket']);
  });

  it('lists no more fields than somebody can read', async () => {
    const many = Object.fromEntries(
      Array.from({ length: 21 }, (_, i) => [`x${i}`, i]),
    );
    const report = await reportOf(signed([genesis, { ...policy, ...many }]));
    expect(report.unknownFields).toHaveLength(20);
  });

  it('may hold a payload that only an unknown kind or field names', async () => {
    const payload = { actionId: 'a-1', part: 'arguments', value: {} };
    const payloads = [canonical(payload)];
    expect(await failureOf(signed([genesis]), { payloads })).toMatchObject({
      kind: 'payload',
    });
    for (const body of [{ kind: 'pause' }, { ...policy, ticket: 'T-1' }]) {
      const report = await reportOf(signed([genesis, body]), {
        payloads,
        allowUnknownKinds: true,
      });
      expect(report.payloads).toMatchObject({ matched: 0, unnamed: 1 });
    }
  });

  it('accepts the reserved values', async () => {
    const lines = signed([
      genesis,
      { ...samples.approval, channel: 'client-relayed' },
      { ...samples.intent, leg: 1, stopEpoch: 3 },
      { ...samples.outcome, leg: 1 },
    ]);
    const report = await reportOf(lines);
    expect(report.holds.approved['client-relayed']).toBe(1);
    expect(report).toMatchObject({ openIntents: [], irregular: 0 });
  });

  it('reports an outcome or a resolution of nothing', async () => {
    const lines = signed([genesis, samples.outcome, samples.resolution]);
    expect((await reportOf(lines)).irregular).toBe(2);
  });
});

describe('checkpoints', () => {
  const five = (body: Body) => Array.from({ length: 5 }, () => body);
  const long = signed([genesis, ...five(samples.policy)]);
  const points = long.map(checkpointOf);

  it('say how far the file is fixed from outside', async () => {
    expect(await reportOf(long)).not.toHaveProperty('anchoredSeq');
    expect(
      await reportOf(long, { checkpoints: points.slice(0, 4) }),
    ).toMatchObject({ anchoredSeq: 3, lastSeq: 5 });
    expect((await reportOf(long, { checkpoints: points })).anchoredSeq).toBe(5);
  });

  it('may be out of order, repeated, torn or missing after a crash', async () => {
    const torn = points[2]!.slice(0, 50);
    const report = await reportOf(long, {
      checkpoints: [points[4]!, torn, points[0]!, points[4]!, points[1]!, null],
    });
    expect(report).toMatchObject({
      anchoredSeq: 4,
      checkpoints: { newestSeq: 4, unreadable: 2, otherLedgers: 0 },
    });
  });

  it('find a file that was cut', async () => {
    const failure = await failureOf(long.slice(0, 3), { checkpoints: points });
    expect(failure).toEqual({
      kind: 'truncated',
      message: 'the file ends at seq 2, and an outside checkpoint names seq 5',
    });
  });

  it('find a history that was sealed again with the real key', async () => {
    const rewritten = signed([
      genesis,
      ...five({ ...samples.policy, activatedBy: 'os:mallory' }),
    ]);
    const newest = checkpointOf(rewritten[5]!);
    expect((await reportOf(rewritten)).lastSeq).toBe(5);
    expect(
      await failureOf(rewritten, { checkpoints: [points[3]!] }),
    ).toMatchObject({ kind: 'checkpoint', seq: 3 });
    // An old checkpoint counts beside a newer one of the new history.
    expect(
      await failureOf(rewritten, { checkpoints: [newest, points[2]!] }),
    ).toMatchObject({ kind: 'checkpoint', seq: 2 });
    expect(
      (await failureOf(rewritten, { checkpoints: [newest, points[5]!] })).kind,
    ).toBe('checkpoint');
  });

  it('must agree with each other', async () => {
    const message = 'two of the given checkpoints for seq 2 differ';
    const h = 'a'.repeat(64);
    for (const other of [
      { h, seal: sealOf(2, h) },
      { h },
      { seal: sealOf(2, h) },
    ]) {
      const checkpoints = [points[2]!, change(points[2]!, other)];
      expect(await failureOf(long, { checkpoints })).toEqual({
        kind: 'checkpoint',
        message,
      });
    }
  });

  it('do not show that a file was cut when nobody sealed them', async () => {
    const forged = change(points[5]!, { seal: sealOf(4, 'x') });
    expect(
      await failureOf(long.slice(0, 3), { checkpoints: [forged] }),
    ).toMatchObject({ kind: 'checkpoint' });
  });

  it('must be for this ledger, readable and sealed', async () => {
    const other = change(points[1]!, { ledger: '0'.repeat(32) });
    const unsealed = change(points[1]!, { seal: sealOf(9, 'x') });
    for (const checkpoints of [[], ['torn'], [other], [unsealed]]) {
      expect((await failureOf(long, { checkpoints })).kind).toBe('checkpoint');
    }
    expect(
      (await reportOf(long, { checkpoints: [other, points[5]!] })).checkpoints,
    ).toEqual({ newestSeq: 5, unreadable: 0, otherLedgers: 1 });
  });

  it('can be replaced by the expected head', async () => {
    const { h } = parse(long[3]!);
    expect(await reportOf(long, { expectedHead: h })).toMatchObject({
      expectedHeadSeq: 3,
      anchoredSeq: 3,
    });
    expect((await failureOf(long.slice(0, 3), { expectedHead: h })).kind).toBe(
      'expected-head',
    );
  });
});

describe('the trail of the ledger that this one replaced', () => {
  const older = { ledger: '0'.repeat(32) };
  const policy = { ...samples.policy, ...older };
  const old = signed([{ ...genesis, ...older }, policy, policy, policy]);
  const link = {
    ...{ ...older, seq: 2, h: parse(old[2]!).h },
    ...{ operator: 'os:dana', reason: 'x', limits: 'exhausted' },
    ...{ complete: true, carried: 0, repeats: 'ask' },
  };
  const trail = signed([{ ...genesis, previous: link }]);

  it('is the one that holds the record of the link', async () => {
    const report = await reportOf(trail, { previous: old });
    expect(report.previous).toEqual({ ...link, linked: { linesAfter: 1 } });
  });

  it.each<[string, string[]]>([
    [
      'has another record there, in a chain of its own',
      signed([
        { ...genesis, ...older },
        policy,
        { ...policy, activatedBy: 'os:mallory' },
      ]),
    ],
    ['has a changed number', [old[0]!, change(old[1]!, { seq: 2 }), old[2]!]],
    ['lost a record', [old[0]!, old[2]!, old[3]!]],
    ['ends before it', old.slice(0, 2)],
    ['is the one of another ledger', vectorLines],
  ])('is not one that %s', async (_, previous) => {
    expect(await failureOf(trail, { previous })).toMatchObject({
      kind: 'previous',
      seq: 0,
    });
  });
});

it.each([
  ['a-1', 'a-1'],
  ['two words', '"two words"'],
  ['', '""'],
  ['x\x1b[2K', '"x\\u001b[2K"'],
  ['\u{e9}', '"\\u00e9"'],
  ['x'.repeat(80), 'x'.repeat(80)],
  ['x'.repeat(81), `"${'x'.repeat(80)}..."`],
  [`${'x'.repeat(79)} `, `"${'x'.repeat(79)} "`],
  [7, '7'],
  [undefined, 'none'],
])('prints %j as %s', (value, text) => {
  expect(printable(value)).toBe(text);
});

describe('the commands', () => {
  let stateDir: string;
  let keys: Keys;
  let book: Ledger;
  const at = (name: string) => join(stateDir, name);

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'mcpose-hold-verify-'));
    keys = newKeys(stateDir);
    book = createLedger({ stateDir, keys });
  });

  afterEach(() => {
    book.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  async function run(...args: string[]) {
    let stdout = '';
    let stderr = '';
    const exitCode = await main(
      args,
      {
        stdout: (text) => (stdout += text),
        stderr: (text) => (stderr += text),
      },
      {},
    );
    expect(stdout + stderr).not.toMatch(/complete|every call/i);
    return { stdout, stderr, exitCode };
  }

  /** Runs `export` and leaves the trail in trail.jsonl. */
  async function exportTrail(...more: string[]) {
    const result = await run('export', '--state', stateDir, ...more);
    if (result.exitCode === 0) writeFileSync(at('trail.jsonl'), result.stdout);
    return result;
  }

  const verify = (...more: string[]) =>
    run(
      'verify',
      at('trail.jsonl'),
      '--public-key',
      at('keys/signing.pub'),
      ...more,
    );
  const checkpoints = () => ['--checkpoints', at('checkpoints.jsonl')];

  const add = (...inputs: RecordInput[]) =>
    book.transaction((tx) => {
      for (const input of inputs) tx.append(input);
    });

  /** A held call with payloads, up to its unknown outcome. */
  function heldCall(actionId: string, holdId: string): void {
    const ids = { actionId, holdId };
    book.transaction((tx) => {
      const argumentsCommitment = tx.putPayload(actionId, 'arguments', {
        id: 'vol-1',
        size: 5,
      });
      const summaryCommitment = tx.putPayload(actionId, 'summary', 'HOLD');
      tx.run(
        `INSERT INTO holds (hold_id, action_id, state, authorization_digest,
          rule_id, reason, opened_at, expires_at)
          VALUES (?, ?, 'consumed', '', '', '', 0, 0)`,
        holdId,
        actionId,
      );
      tx.append({
        ...samples.hold,
        ...ids,
        argumentsCommitment,
        summaryCommitment,
      });
      tx.append({ ...samples.approval, ...ids });
      tx.append({ ...samples.intent, ...ids, argumentsCommitment });
    });
    book.transaction((tx) =>
      tx.append({
        ...samples.outcome,
        actionId,
        resultCommitment: tx.putPayload(actionId, 'result', { ok: false }),
      }),
    );
  }

  it('verify an exported trail with only a public key file', async () => {
    add(samples.policy, samples.start);
    await exportTrail();
    rmSync(at('keys/secret.key'));
    rmSync(at('keys/signing.pem'));

    const { stdout, stderr, exitCode } = await verify();
    expect({ stderr, exitCode }).toEqual({ stderr: '', exitCode: 0 });
    expect(stdout).toContain('keyed chain  not checked (no secret given)');
    expect(stdout).toContain(
      'warning      no outside checkpoint given: removal of the newest records cannot be detected',
    );
    expect(stdout).toContain(
      'not covered  traffic that did not pass through this wrapper',
    );
    expect(stdout.trimEnd().split('\n').at(-1)).toBe(
      'result       VERIFIED up to seq 2, as far as this file goes',
    );
  });

  it('say that the keyed chain was checked with the secret', async () => {
    await exportTrail();
    const { stdout, exitCode } = await verify(
      '--secret-file',
      at('keys/secret.key'),
      ...checkpoints(),
    );
    expect(exitCode).toBe(0);
    expect(stdout).toContain('keyed chain  ok        checked with the secret');
    expect(stdout).toMatch(/^result {7}VERIFIED up to seq 0$/m);
    expect(stdout).not.toContain('warning');
  });

  it('name the record that was changed, and vouch for nothing else', async () => {
    add(samples.policy);
    add(samples.start);
    await exportTrail();
    const text = readFileSync(at('trail.jsonl'), 'utf8');
    writeFileSync(at('trail.jsonl'), text.replace('os:dana', 'os:eve'));
    expect(await verify()).toEqual({
      stdout: `not covered  traffic that did not pass through this wrapper
result       FAILED at seq 1: hash chain mismatch, the record was changed or records before it were removed
`,
      stderr: '',
      exitCode: 1,
    });
  });

  it('find a cut file with checkpoints, and warn without them', async () => {
    add(samples.policy);
    add(samples.start);
    await exportTrail();
    const lines = readFileSync(at('trail.jsonl'), 'utf8').split('\n');
    writeFileSync(at('trail.jsonl'), `${lines.slice(0, 2).join('\n')}\n`);

    const cut = await verify(...checkpoints());
    expect(cut.exitCode).toBe(1);
    expect(cut.stdout).toContain(
      'result       FAILED: the file ends at seq 1, and an outside checkpoint names seq 2',
    );
    const alone = await verify();
    expect(alone.exitCode).toBe(0);
    expect(alone.stdout).toContain('removal of the newest records cannot');
    expect(alone.stdout).toContain(
      'VERIFIED up to seq 1, as far as this file goes',
    );
  });

  it('claim no more than an older checkpoint proves', async () => {
    writeFileSync(at('old.jsonl'), readFileSync(at('checkpoints.jsonl')));
    appendFileSync(at('old.jsonl'), '{"at":"20');
    add(samples.policy);
    await exportTrail();
    const { stdout, exitCode } = await verify('--checkpoints', at('old.jsonl'));
    expect(exitCode).toBe(0);
    expect(stdout).toContain('1 line of the checkpoint file could not be read');
    expect(stdout).toContain(
      'nothing from outside fixes the records after seq 0',
    );
    expect(stdout).toContain(
      'result       VERIFIED up to seq 0, and from there to seq 1 only as far as this file goes',
    );
  });

  it('count what the records say', async () => {
    const second = { actionId: 'a-2', holdId: 'H-2' };
    const third = { actionId: 'a-3', holdId: 'H-3' };
    const fifth = { actionId: 'a-5', holdId: 'H-5' };
    add(samples.read, { ...samples.read, mode: 'observe' }, samples.refusal);
    add(samples.hold, samples.approval, samples.intent, samples.outcome);
    add(samples.resolution, samples['late-answer'], samples.conflict);
    add(
      { ...samples.hold, ...second },
      { ...samples.approval, ...second, channel: 'same-user' },
      { ...samples.void, ...second },
      { ...samples.hold, ...third },
      { ...samples.approval, ...third, decision: 'deny' },
      { ...samples.hold, actionId: 'a-4', holdId: 'H-4' },
      { ...samples.hold, ...fifth },
      { ...samples.void, ...fifth, cause: 'policy-changed' },
      { ...samples.intent, actionId: 'a-6', effect: 'read' },
      { ...samples.intent, actionId: 'a-7' },
      { ...samples.outcome, actionId: 'a-7', detail: 'deadline' },
    );
    const { stdout } = await exportTrail();
    const report = await reportOf(stdout.trimEnd().split('\n'), {
      publicKey: keys.publicKey,
    });
    expect(report).toMatchObject({
      records: 22,
      seals: 5,
      calls: { changing: 2, reads: 3, refused: 1, observed: 1 },
      holds: {
        opened: 5,
        approved: {
          'separate-principal': 1,
          'same-user': 1,
          'client-relayed': 0,
        },
        declined: 1,
        expired: 1,
        voided: 1,
        pending: 1,
      },
      openIntents: [{ actionId: 'a-6', tool: 'volume_delete', seq: 19 }],
      unresolved: [{ actionId: 'a-7', tool: 'volume_delete', seq: 21 }],
      resolved: 1,
      settledByDeadline: 1,
      lateAnswers: 1,
      conflicts: 1,
      irregular: 0,
    });

    const printed = (await verify()).stdout;
    for (const line of [
      'calls        2 changing, 3 reads, 1 refused, 1 of them in observe mode',
      'holds        5 opened: 2 approved (1 separate-principal, 1 same-user), 1 declined, 1 expired, 1 voided, 1 pending',
      'open         unknown outcome: action a-7 (volume_delete) at seq 21, needs resolve',
      'open         intent without an outcome: action a-6 (volume_delete) at seq 19',
      'settled      1 action settled unknown by deadline, 1 resolved',
      'conflicts    1, late answers 1',
    ]) {
      expect(printed).toContain(`${line}\n`);
    }
  });

  it('check payloads against their commitments', async () => {
    heldCall('a-1', 'H-1');
    heldCall('a-2', 'H-2');
    const path = at('payloads.jsonl');
    const args = ['--payloads', path];
    await exportTrail('--with-payloads', path);
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    const text = readFileSync(path, 'utf8');
    expect(text.trimEnd().split('\n')).toHaveLength(6);
    expect((await verify(...args)).stdout).toContain(
      'payloads     8 commitments matched\n',
    );

    writeFileSync(path, text.replace('"size":5', '"size":500'));
    const changed = await verify(...args);
    expect(changed.exitCode).toBe(1);
    expect(changed.stdout).toContain(
      'FAILED at seq 1: payload mismatch, the given arguments of action a-1',
    );

    // Another reader could show the first of two equal keys.
    writeFileSync(path, text.replace('"size":5', '"size":500,"size":5'));
    expect((await verify(...args)).stdout).toContain(
      'line 1 of the payload file',
    );

    const [line] = text.split('\n') as [string];
    writeFileSync(path, `${text}${line.replace('"size":5', '"size":6')}\n`);
    expect((await verify(...args)).stdout).toContain('differs from an earlier');

    // No record names this one, so nothing vouches for it.
    writeFileSync(path, `${text}${line.replace('a-1', 'a-9')}\n`);
    expect((await verify(...args)).stdout).toContain(
      'no record names the given arguments of action a-9',
    );
  });

  it('verify a trail with an erased action and name it', async () => {
    heldCall('a-1', 'H-1');
    heldCall('a-2', 'H-2');
    const db = new DatabaseSync(at('ledger.db'));
    db.exec("DELETE FROM action_keys WHERE action_id = 'a-1'");
    db.close();
    const path = at('payloads.jsonl');
    await exportTrail('--with-payloads', path);
    const { stdout, exitCode } = await verify('--payloads', path);
    expect(exitCode).toBe(0);
    expect(stdout).toContain(
      'payloads     4 commitments matched, 4 not checkable without a key or value (actions: a-1',
    );
  });

  it('print a name from the trail without its control characters', async () => {
    add({
      ...samples.intent,
      tool: 'x\x1b[2K\nresult       VERIFIED up to seq 999',
    });
    await exportTrail();
    const { stdout } = await verify();
    expect(stdout).not.toContain('\x1b');
    expect(stdout).toMatch(/"x\\u[0-9a-f]{4}\[2K\\nresult/);
    expect(stdout.match(/^result/gm)).toHaveLength(1);
  });

  it('never overwrite a payload file', async () => {
    const path = at('payloads.jsonl');
    writeFileSync(path, 'mine');
    const result = await exportTrail('--with-payloads', path);
    expect(result).toMatchObject({ stdout: '', exitCode: 1 });
    expect(readFileSync(path, 'utf8')).toBe('mine');
  });

  it('find bytes that are not UTF-8', async () => {
    add({ ...samples.start, upstream: '\u{fffd}' });
    await exportTrail();
    const bytes = readFileSync(at('trail.jsonl'));
    const found = bytes.indexOf('\u{fffd}');
    writeFileSync(
      at('trail.jsonl'),
      Buffer.concat([
        bytes.subarray(0, found),
        Buffer.from([0xff]),
        bytes.subarray(found + 3),
      ]),
    );
    expect((await verify()).stdout).toContain('FAILED at seq 1: malformed');
  });

  it('refuse a line that is too long for a record', async () => {
    writeFileSync(at('trail.jsonl'), 'x'.repeat(17 * 1024 * 1024));
    expect((await verify()).stdout).toContain('FAILED at seq 0: malformed');
  });

  it.each([
    [['verify']],
    [['verify', 'trail.jsonl']],
    [['verify', 'a', 'b', '--public-key', 'k']],
    [['verify', 'a', '--public-key', 'k', '--expect-head', 'ABC']],
    [['verify', 'a', '--public-key', '/nonexistent/key']],
    [['verify', 'a', '--publickey', 'k']],
    [['export', 'extra']],
  ])('refuse the command line %j', async (args) => {
    const result = await run(...args);
    expect(result).toMatchObject({ stdout: '', exitCode: 2 });
    expect(result.stderr).toContain('mcpose-hold: ');
  });

  it('fail, and verify nothing, without the file', async () => {
    expect(await verify()).toMatchObject({ stdout: '', exitCode: 1 });
  });

  it.each(['export', 'verify'])('print help for %s', async (command) => {
    const result = await run(command, '--help');
    expect(result.stdout).toContain('Usage: mcpose-hold');
    expect(result.exitCode).toBe(0);
  });
});
