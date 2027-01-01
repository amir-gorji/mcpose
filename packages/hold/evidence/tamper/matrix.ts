// Every way to change a trail that the tests know, each with exactly what the
// verifier must say about it.
import { createHash } from 'node:crypto';
import { canonicalArguments as canonical } from '../cases.ts';
import type { Judged } from '../scorecard.ts';
import {
  type Export,
  type Files,
  type Package,
  Reference,
  type Verdict,
} from './reference.ts';

type Body = Record<string, unknown>;
interface Line {
  seq: number;
  body: Body;
  h: string;
  m: string;
  seal?: string;
}

/** The trail to change, with the places that the cases go for. */
export class Target {
  readonly reference: Reference;
  readonly files: Export;
  readonly records: readonly Line[];

  constructor(reference: Reference) {
    this.reference = reference;
    this.files = reference.whole;
    this.records = this.files.trail.map((line) => JSON.parse(line) as Line);
  }

  /** The record of this kind about the held call in the middle. */
  seqOf(kind: string): number {
    return this.records.findIndex(
      ({ body }) => body['kind'] === kind && body['actionId'] === HELD,
    );
  }

  /** The first record of this kind, whatever it is about. */
  firstOf(kind: string): number {
    return this.records.findIndex(({ body }) => body['kind'] === kind);
  }

  get last(): number {
    return this.records.length - 1;
  }

  /** The trail with one line replaced by others. */
  replaced(seq: number, ...lines: string[]): string[] {
    return spliced(this.files.trail, seq, 1, ...lines);
  }

  /** The trail with other members in one record. */
  changed(seq: number, members: Partial<Line>): string[] {
    return this.replaced(seq, canonical({ ...this.records[seq], ...members }));
  }

  /** The trail with other fields in one body. */
  body(seq: number, fields: Body): string[] {
    const body = { ...this.records[seq]!.body, ...fields };
    return this.changed(seq, { body });
  }

  /**
   * The trail with other records from one on, and the hash chain made to fit.
   * Anybody can do that. Who holds the signing key can also seal it.
   */
  rewritten(from: number, records: readonly Line[], sealed = false): string[] {
    let prev = this.records[from - 1]!.h;
    return [
      ...this.files.trail.slice(0, from),
      ...records.map(({ body: given, m, seal }, i) => {
        const seq = from + i;
        const body: Body = { ...given, seq };
        const h = sha256(canonical({ d: 'mcpose-hold/t1/h', prev, body }));
        prev = h;
        const { ledger } = body;
        const preimage = canonical({
          d: 'mcpose-hold/t1/seal',
          ledger,
          seq,
          h,
        });
        return canonical({
          ...{ seq, body, h, m },
          ...(seal !== undefined && {
            seal: sealed ? this.reference.seal(preimage) : seal,
          }),
        });
      }),
    ];
  }

  /** The seq of the first seal from a record on. */
  sealFrom(seq: number): number {
    return this.records.findIndex((r) => r.seq >= seq && r.seal !== undefined);
  }

  commitments(actionId?: string): number {
    return this.records
      .filter(({ body }) => !actionId || body['actionId'] === actionId)
      .flatMap(({ body }) => Object.keys(body))
      .filter((field) => field.endsWith('Commitment')).length;
  }
}

/** A copy of the lines with some replaced, as `Array.prototype.splice` does. */
function spliced(
  lines: readonly string[],
  from: number,
  count: number,
  ...others: string[]
): string[] {
  const copy = [...lines];
  copy.splice(from, count, ...others);
  return copy;
}

const HELD = 'a-12-held';
const sha256 = (text: string) =>
  createHash('sha256').update(text).digest('hex');
/** Another character in one place, and never the same one. */
const flip = (text: string, at = 10) =>
  text.slice(0, at) + (text[at] === '0' ? '1' : '0') + text.slice(at + 1);

// ── What the verifier says ───────────────────────────────────────────────────

const failed = (message: string, seq?: number): Verdict => ({
  exitCode: 1,
  result: `FAILED${seq === undefined ? '' : ` at seq ${seq}`}: ${message}`,
  warnings: [],
});
const HASH =
  'hash chain mismatch, the record was changed or records before it were removed';
const SEAL = 'seal mismatch, it is not by the given public key';
const MALFORMED = 'malformed line, it is not one record in canonical form';
const KEYED =
  'keyed chain mismatch, the record was not written with the given secret';
const CHECKPOINT =
  'checkpoint mismatch, the trail was rewritten after an outside checkpoint of this record was made';
const sequence = (found: number) =>
  `sequence mismatch, found seq ${found}: a record is missing, repeated or out of order`;
const ends = (at: number, named: number) =>
  `the file ends at seq ${at}, and an outside checkpoint names seq ${named}`;
const payload = (part: string) =>
  `payload mismatch, the given ${part} of action ${HELD} is not what was recorded`;

const verified = (result: string, more: Partial<Verdict> = {}): Verdict => ({
  exitCode: 0,
  result: `VERIFIED up to seq ${result}`,
  warnings: [],
  keyedChain: 'not checked (no secret given)',
  payloads: 'not checkable (no payload file given)',
  ...more,
});
const WITH_SECRET = 'ok        checked with the secret';
/** Without a checkpoint from outside, and never said without the warning. */
const unanchored = (last: number, more?: Partial<Verdict>) =>
  verified(`${last}, as far as this file goes`, {
    warnings: [
      'no outside checkpoint given: removal of the newest records cannot be detected',
    ],
    ...more,
  });

// ── The cases ────────────────────────────────────────────────────────────────

/**
 * - `detected`: it is at or before the checkpoint, so it has to fail.
 * - `not covered`: the verifier cannot see it, and has to say what it did not
 *   check.
 * - `twin`: nobody did anything wrong, so it has to verify.
 */
type Class = 'detected' | 'not covered' | 'twin';

export interface TamperCase {
  readonly name: string;
  readonly is: Class;
  /** What the verifier is given. The checkpoints are, unless left out here. */
  readonly files: (target: Target) => Partial<Files>;
  readonly withSecret?: boolean;
  readonly says: (target: Target) => Verdict;
}

/** A change that is found at the record it is made to. */
const at = (
  kind: string,
  name: string,
  message: string,
  change: (target: Target, seq: number) => string[],
  withSecret = false,
): TamperCase => ({
  name,
  is: 'detected',
  files: (target) => ({ trail: change(target, target.seqOf(kind)) }),
  withSecret,
  says: (target) => failed(message, target.seqOf(kind)),
});

/** Another value in the first record of a kind, which the hash chain finds. */
const first = (
  kind: string,
  name: string,
  fields: (body: Body) => Body,
): TamperCase => ({
  name,
  is: 'detected',
  files: (target) => {
    const seq = target.firstOf(kind);
    return { trail: target.body(seq, fields(target.records[seq]!.body)) };
  },
  says: (target) => failed(HASH, target.firstOf(kind)),
});

/** Another value in a body, which the hash chain finds. */
const field = (kind: string, name: string, fields: Body): TamperCase =>
  at(kind, `${kind}: ${name}`, HASH, (target, seq) => target.body(seq, fields));

const member = (
  name: string,
  message: string,
  key: 'h' | 'm' | 'seal',
  change: (value: string) => string,
): TamperCase =>
  at(
    'outcome',
    name,
    message,
    (target, seq) =>
      target.changed(seq, { [key]: change(target.records[seq]![key]!) }),
    key === 'm',
  );

const withoutPayloadKey = (line: string): string => {
  const given = JSON.parse(line) as Body;
  return given['actionId'] === HELD
    ? canonical({ ...given, key: undefined })
    : line;
};

/** The payload file with the values of the held call changed. */
const payloads = (
  { files }: Target,
  change: (value: unknown, part: string) => unknown,
) =>
  files.payloads.map((line) => {
    const given = JSON.parse(line) as Body;
    if (given['actionId'] !== HELD) return line;
    const value = change(given['value'], given['part'] as string);
    return canonical({ ...given, value });
  });

/** Up to this record the trail is cut. It has a seal. */
const cutAt = (target: Target) => target.seqOf('outcome');

export const TAMPER_CASES: readonly TamperCase[] = [
  // One changed value in one record.
  field('intent', 'one character of a name', { tool: 'volume_delets' }),
  field('intent', 'the mode', { mode: 'observe' }),
  field('intent', 'the declared effect', { effect: 'read' }),
  field('intent', 'the writer', { writer: 'w-2' }),
  field('intent', 'the upstream', { upstream: 'other' }),
  field('intent', 'a required field dropped', { writer: undefined }),
  field('intent', 'an optional field dropped', { limitIds: undefined }),
  field('intent', 'a field added', { note: 'x' }),
  field('approval', 'the channel', { channel: 'same-user' }),
  field('approval', 'the kind', { kind: 'void' }),
  field('approval', 'the kind dropped', { kind: undefined }),
  field('outcome', 'unknown turned into succeeded', { outcome: 'succeeded' }),
  at('intent', 'intent: one bit of a commitment', HASH, (target, seq) => {
    const old = target.records[seq]!.body['argumentsCommitment'] as string;
    const bit = (parseInt(old[0]!, 16) ^ 1).toString(16);
    return target.body(seq, { argumentsCommitment: bit + old.slice(1) });
  }),
  first('start', 'the version in a start record', () => ({
    packageVersion: '9.9.9',
  })),
  first('genesis', 'the ledger id in the genesis record', () => ({
    ledger: '0'.repeat(32),
  })),

  // What a new ledger says about the one that it replaced.
  first('genesis', 'genesis: the number of calls carried over', (body) => ({
    previous: { ...(body['previous'] as Body), carried: 0 },
  })),
  first('genesis', 'genesis: limits that started at zero', (body) => ({
    previous: { ...(body['previous'] as Body), limits: 'reset' },
  })),
  first('genesis', 'genesis: the link dropped', () => ({
    previous: undefined,
  })),
  first('carried', 'carried: the tool', () => ({ tool: 'volume_list' })),
  first('carried', 'carried: since when', () => ({
    since: '2027-01-18T09:30:00.000Z',
  })),
  {
    name: 'a carried record removed, and the hash chain made to fit',
    is: 'detected',
    files: (target) => {
      const seq = target.firstOf('carried');
      return { trail: target.rewritten(seq, target.records.slice(seq + 1)) };
    },
    // It was sealed, and the record in its place is not.
    says: (target) => failed(CHECKPOINT, target.firstOf('carried')),
  },
  at(
    'intent',
    'another position number beside the body',
    sequence(7),
    (t, seq) => t.changed(seq, { seq: 7 }),
  ),

  // The values beside the body.
  member('one character of h', HASH, 'h', flip),
  member('h in upper case', MALFORMED, 'h', (h) => h.toUpperCase()),
  member('h with one more character', MALFORMED, 'h', (h) => `${h}0`),
  member('one character of m, with the secret', KEYED, 'm', flip),
  member('m in upper case', MALFORMED, 'm', (m) => m.toUpperCase()),
  member('m cut short', MALFORMED, 'm', (m) => m.slice(1)),
  member('one character of a seal', SEAL, 'seal', flip),
  member('a seal cut short', SEAL, 'seal', (seal) => seal.slice(4)),
  member('a seal without its padding', SEAL, 'seal', (s) => s.slice(0, -2)),
  member('a seal spelled another way', SEAL, 'seal', (seal) => {
    // The last character before the padding has four bits that say nothing.
    const last = seal.charCodeAt(seal.length - 3);
    return `${seal.slice(0, -3)}${String.fromCharCode(last + 1)}==`;
  }),
  at('outcome', 'the seal of another record', SEAL, (target, seq) =>
    target.changed(seq, { seal: target.records[target.last]!.seal! }),
  ),

  // Records that are gone, moved or new.
  {
    name: 'a record removed',
    is: 'detected',
    files: (target) => ({ trail: target.replaced(target.seqOf('intent')) }),
    says: (target) => {
      const seq = target.seqOf('intent');
      return failed(sequence(seq + 1), seq);
    },
  },
  {
    name: 'a record removed, and the rest renumbered',
    is: 'detected',
    files: (target) => {
      const seq = target.seqOf('intent');
      const rest = target.records.slice(seq + 1).map((record) =>
        canonical({
          ...record,
          seq: record.seq - 1,
          body: { ...record.body, seq: record.seq - 1 },
        }),
      );
      return { trail: [...target.files.trail.slice(0, seq), ...rest] };
    },
    says: (target) => failed(HASH, target.seqOf('intent')),
  },
  {
    name: 'a record removed, and the hash chain made to fit',
    is: 'detected',
    files: (target) => {
      const seq = target.seqOf('approval');
      return { trail: target.rewritten(seq, target.records.slice(seq + 1)) };
    },
    says: (target) => failed(SEAL, target.seqOf('approval')),
  },
  {
    name: 'two records swapped',
    is: 'detected',
    files: (target) => {
      const seq = target.seqOf('approval');
      const { trail } = target.files;
      return {
        trail: spliced(trail, seq, 2, trail[seq + 1]!, trail[seq]!),
      };
    },
    says: (target) => {
      const seq = target.seqOf('approval');
      return failed(sequence(seq + 1), seq);
    },
  },
  {
    name: 'a record inserted',
    is: 'detected',
    files: (target) => {
      const seq = target.seqOf('intent');
      const { trail } = target.files;
      return { trail: spliced(trail, seq, 0, trail[seq - 1]!) };
    },
    says: (target) => {
      const seq = target.seqOf('intent');
      return failed(sequence(seq - 1), seq);
    },
  },
  {
    name: 'a record inserted, and the hash chain made to fit',
    is: 'detected',
    files: (target) => {
      const seq = target.seqOf('approval');
      const rest = target.records.slice(seq);
      return { trail: target.rewritten(seq, [rest[0]!, ...rest]) };
    },
    // Where the intent was sealed is now a record without a seal.
    says: (target) => failed(CHECKPOINT, target.seqOf('intent')),
  },
  {
    name: 'a body rewritten, and the hash chain made to fit',
    is: 'detected',
    files: (target) => ({ trail: forged(target) }),
    says: (target) => failed(SEAL, target.sealFrom(target.seqOf('approval'))),
  },
  {
    name: 'a body rewritten and sealed again with the signing key',
    is: 'detected',
    files: (target) => ({ trail: forged(target, true) }),
    says: (target) =>
      failed(CHECKPOINT, target.sealFrom(target.seqOf('approval'))),
  },
  {
    name: 'the same with no checkpoint',
    is: 'not covered',
    files: (target) => ({
      trail: forged(target, true),
      checkpoints: undefined,
    }),
    says: (target) => unanchored(target.last),
  },

  // The end of the trail.
  {
    name: 'the tail cut at a seal',
    is: 'detected',
    files: (target) => ({
      trail: target.files.trail.slice(0, cutAt(target) + 1),
    }),
    says: (target) => failed(ends(cutAt(target), target.last)),
  },
  {
    name: 'the tail cut at a seal, with no checkpoint',
    is: 'not covered',
    files: (target) => ({
      trail: target.files.trail.slice(0, cutAt(target) + 1),
      checkpoints: undefined,
    }),
    says: (target) => unanchored(cutAt(target)),
  },
  {
    name: 'the tail cut after the newest checkpoint that is given',
    is: 'not covered',
    files: (target) => ({
      trail: target.files.trail.slice(0, cutAt(target) + 1),
      checkpoints: target.reference.older.checkpoints,
    }),
    says: (target) => {
      const anchored = target.reference.older.trail.length - 1;
      return verified(
        `${anchored}, and from there to seq ${cutAt(target)} only as far as this file goes`,
        {
          warnings: [
            `nothing from outside fixes the records after seq ${anchored}: removal of the newest records cannot be detected`,
          ],
        },
      );
    },
  },
  {
    name: 'the tail cut inside a commit',
    is: 'detected',
    files: (target) => ({
      trail: target.files.trail.slice(0, target.seqOf('approval') + 1),
      checkpoints: undefined,
    }),
    says: (target) =>
      failed(
        'the last record has no seal, so the file was cut inside a commit',
        target.seqOf('approval'),
      ),
  },
  {
    name: 'every record removed',
    is: 'detected',
    files: () => ({ trail: [] }),
    says: () =>
      failed('the file is empty, and a trail starts with a genesis record'),
  },
  {
    name: 'an older copy of the trail',
    is: 'detected',
    files: ({ reference }) => ({ trail: reference.older.trail }),
    says: ({ reference, last }) =>
      failed(ends(reference.older.trail.length - 1, last)),
  },
  {
    name: 'an older copy of the trail, with no checkpoint',
    is: 'not covered',
    files: ({ reference }) => ({
      trail: reference.older.trail,
      checkpoints: undefined,
    }),
    says: ({ reference }) => unanchored(reference.older.trail.length - 1),
  },

  // The payloads beside the trail.
  {
    name: 'a payload value changed',
    is: 'detected',
    files: (target) => ({
      payloads: payloads(target, (value, part) =>
        part === 'arguments' ? { id: 'vol-12', size: 13 } : value,
      ),
    }),
    says: (target) => failed(payload('arguments'), target.seqOf('hold')),
  },
  {
    name: 'two payloads of one action swapped',
    is: 'detected',
    files: (target) => ({
      payloads: payloads(target, (value, part) => {
        if (part === 'result') return { ok: true };
        return part === 'late-result' ? { ok: false } : value;
      }),
    }),
    says: (target) => failed(payload('result'), target.seqOf('outcome')),
  },

  // What only the secret can show.
  {
    name: 'one character of m, without the secret',
    is: 'not covered',
    files: (target) => {
      const seq = target.seqOf('outcome');
      return {
        trail: target.changed(seq, { m: flip(target.records[seq]!.m) }),
      };
    },
    says: (target) => verified(`${target.last}`),
  },

  // Nobody did anything wrong.
  {
    name: 'the untouched trail with everything that there is',
    is: 'twin',
    files: ({ files }) => files,
    withSecret: true,
    says: (target) =>
      verified(`${target.last}`, {
        keyedChain: WITH_SECRET,
        payloads: `${target.commitments()} commitments matched`,
      }),
  },
  {
    name: 'the untouched trail alone',
    is: 'twin',
    files: () => ({ checkpoints: undefined }),
    says: (target) => unanchored(target.last),
  },
  {
    name: 'the key of an action deleted',
    is: 'twin',
    files: ({ files }) => ({ payloads: files.payloads.map(withoutPayloadKey) }),
    says: (target) => {
      const erased = target.commitments(HELD);
      return verified(`${target.last}`, {
        payloads: `${target.commitments() - erased} commitments matched, ${erased} not checkable without a key or value (actions: ${HELD}, ...)`,
      });
    },
  },
];

/** Who approved the call in the middle is another person now. */
function forged(target: Target, sealed = false): string[] {
  const seq = target.seqOf('approval');
  const [approval, ...rest] = target.records.slice(seq) as [Line, ...Line[]];
  const body = { ...approval.body, approver: 'eve' };
  return target.rewritten(seq, [{ ...approval, body }, ...rest], sealed);
}

/** What the verifier says about one case. */
export const verdictOn = (
  { files, withSecret }: TamperCase,
  target: Target,
): Promise<Verdict> => {
  const { trail, checkpoints } = target.files;
  return target.reference.verify(
    { trail, checkpoints, ...files(target) },
    { withSecret: withSecret === true },
  );
};

// ── Any single byte ──────────────────────────────────────────────────────────

export const MUTATIONS = 500;

/**
 * Changes one byte of the trail at a time, anywhere up to the last checkpoint,
 * and returns what the verifier missed. The places are the same in each run.
 */
export async function undetectedMutations(
  { files, reference }: Target,
  count = MUTATIONS,
): Promise<string[]> {
  const bytes = Buffer.from(files.trail.map((line) => `${line}\n`).join(''));
  const checkpoints = Buffer.from(files.checkpoints.join('\n'));
  const missed: string[] = [];
  let state = 1;
  const random = (below: number) => {
    // The generator of Park and Miller: known, and the same everywhere.
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
  for (let i = 0; i < count; i++) {
    const place = random(bytes.length);
    const trail = Buffer.from(bytes);
    trail[place] = (bytes[place]! + 1 + random(255)) % 256;
    const seq = bytes.subarray(0, place).filter((byte) => byte === 10).length;
    const { result } = await reference.verify(
      { trail, checkpoints },
      { withSecret: true },
    );
    if (!result.startsWith(`FAILED at seq ${seq}: `)) {
      missed.push(
        `byte ${place} of record ${seq}, ${bytes[place]} to ${trail[place]}: ${result}`,
      );
    }
  }
  return missed;
}

/** Criterion P6, on every case and on the single bytes. */
export async function judgeTampering(from: Package): Promise<Judged> {
  const reference = await Reference.write(from);
  try {
    const target = new Target(reference);
    const counts: Record<Class, { cases: number }> = {
      detected: { cases: 0 },
      'not covered': { cases: 0 },
      twin: { cases: 0 },
    };
    const failures: string[] = [];
    for (const test of TAMPER_CASES) {
      counts[test.is].cases++;
      const wanted = JSON.stringify(test.says(target));
      const verdict = JSON.stringify(await verdictOn(test, target));
      if (verdict !== wanted) {
        failures.push(`${test.name}: expected ${wanted}, got ${verdict}`);
      }
    }
    const missed = await undetectedMutations(target);
    failures.push(...missed);
    return {
      status: failures.length > 0 ? 'unmet' : 'met',
      judgedOn: TAMPER_CASES.length + MUTATIONS,
      failures,
      counts: {
        ...counts,
        'single bytes': {
          changed: MUTATIONS,
          detected: MUTATIONS - missed.length,
        },
      },
    };
  } finally {
    reference.remove();
  }
}
