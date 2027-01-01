import type { KeyObject } from 'node:crypto';
import { hexEqual } from './digest.js';
import { keyIdOf, publicKeyFingerprint, subkeyOf, verifySeal } from './keys.js';
import {
  chainHash,
  chainMac,
  type Checkpoint,
  commitmentsOf,
  type ExportedPayload,
  type GenesisInput,
  type KnownBody,
  type LedgerRecord,
  payloadCommitment,
  type PayloadPart,
  readBody,
  readCheckpoint,
  readPayload,
  readRecord,
  sealPreimage,
} from './ledger/format.js';
import { Tally, type TrailCounts } from './tally.js';

/**
 * Exported values, each as the line of text it was exported as, or parsed.
 * Prefer the text: only there can a repeated key or a respelled number be
 * seen. `null` stands for a line that could not be read.
 */
export type Exported<T> =
  Iterable<string | T | null> | AsyncIterable<string | T | null>;

export interface VerifyOptions {
  /** The operator's Ed25519 public key, from a source that you trust. */
  publicKey: KeyObject;
  /** The ledger's secret. Without it the keyed chain is not checked. */
  secret?: Uint8Array;
  /** The lines of a `checkpoints.jsonl` that was kept outside the ledger. */
  checkpoints?: Exported<Checkpoint>;
  /** The `h` of a record that was noted outside the ledger. */
  expectedHead?: string;
  /** The lines of the file that `export --with-payloads` writes. */
  payloads?: Exported<ExportedPayload>;
  /**
   * The lines of the export of the ledger that this one replaced. The check is
   * that it holds the record which the first record here links to.
   */
  previous?: Exported<LedgerRecord>;
  /** Counts records of an unknown kind and does not fail on them. */
  allowUnknownKinds?: boolean;
}

export type MismatchKind =
  | 'malformed'
  | 'sequence'
  | 'format'
  | 'ledger'
  | 'hash-chain'
  | 'public-key'
  | 'secret'
  | 'seal'
  | 'keyed-chain'
  | 'unknown-kind'
  | 'truncated'
  | 'checkpoint'
  | 'expected-head'
  | 'previous'
  | 'payload-file'
  | 'payload';

export interface TrailFailure {
  kind: MismatchKind;
  /** The record at which the check failed, when there is one. */
  seq?: number;
  /** One line of text. Values from the files are quoted and escaped. */
  message: string;
}

export interface TrailReport extends TrailCounts {
  ledger: string;
  format: 't1';
  publicKeyFingerprint: string;
  records: number;
  seals: number;
  lastSeq: number;
  /**
   * The newest record that a checkpoint or the expected head fixes. Up to it,
   * modification, insertion, removal and reordering would have been found.
   * After it, or when it is absent, removal cannot be detected, and the
   * records rest on the word of whoever holds the signing key.
   */
  anchoredSeq?: number;
  checkpoints?: {
    newestSeq: number;
    /** Lines that were not a checkpoint, as after a crash. */
    unreadable: number;
    /** Lines that belong to other ledgers. */
    otherLedgers: number;
  };
  expectedHeadSeq?: number;
  keyedChainChecked: boolean;
  /** What the first record says about the ledger that this one replaced. */
  previous?: NonNullable<GenesisInput['previous']> & {
    /** Only when its export was given, and holds the record of the link. */
    linked?: {
      /** Lines after that record, for which the link says nothing. */
      linesAfter: number;
    };
  };
  payloads?: {
    matched: number;
    /** Commitments without a value or without a key to check them. */
    notCheckable: number;
    /** The first actions among those, at most 10. */
    notCheckableActions: string[];
    /** Payloads that only a kind or field unknown here could name. */
    unnamed: number;
  };
  /** Records of an unknown kind, by kind. They are in no other count. */
  unknownKinds: Record<string, number>;
  /** Fields that this version does not know, at most 20. */
  unknownFields: string[];
}

export type VerifyResult =
  { ok: true; report: TrailReport } | { ok: false; failure: TrailFailure };

class Mismatch extends Error {
  constructor(readonly failure: TrailFailure) {
    super(failure.message);
  }
}

function fail(kind: MismatchKind, message: string, seq?: number): never {
  throw new Mismatch({ kind, message, ...(seq !== undefined && { seq }) });
}

const HEAD = /^[0-9a-f]{64}$/;
const MAX_NAMED_ACTIONS = 10;
const MAX_NAMED_FIELDS = 20;

/**
 * Checks an exported trail as if it came from someone who has everything but
 * the keys, and stops at the first mismatch. Nothing in the data makes it
 * throw. A wrong option throws a TypeError, and an error from one of the
 * iterables is passed on.
 */
export async function verifyTrail(
  records: Exported<LedgerRecord>,
  options: VerifyOptions,
): Promise<VerifyResult> {
  const { publicKey, secret, expectedHead } = options;
  if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519')
    throw new TypeError('publicKey must be an Ed25519 public key');
  if (secret !== undefined && secret.length < 32)
    throw new TypeError('secret must have at least 32 bytes');
  if (expectedHead !== undefined && !HEAD.test(expectedHead))
    throw new TypeError('expectedHead must be 64 lowercase hex characters');

  try {
    return { ok: true, report: await check(records, options) };
  } catch (error) {
    if (error instanceof Mismatch) return { ok: false, failure: error.failure };
    throw error;
  }
}

async function check(
  records: Exported<LedgerRecord>,
  options: VerifyOptions,
): Promise<TrailReport> {
  const { publicKey, secret, expectedHead } = options;
  const chainKey = secret && subkeyOf(secret, 'chain');
  const payloads =
    options.payloads && (await PayloadCheck.load(options.payloads));
  const tally = new Tally();
  const unknownKinds = new Map<string, number>();
  const unknownFields = new Set<string>();

  let ledger = '';
  let previous: TrailReport['previous'];
  let anchors: Anchors | undefined;
  let anchoredSeq: number | undefined;
  let expectedHeadSeq: number | undefined;
  let seals = 0;
  let sealed = false;
  let next = 0;
  let prevH = '';
  let prevM = '';

  for await (const line of records) {
    const at = next++;
    const record = readRecord(line);
    if (record === undefined) {
      fail(
        'malformed',
        'malformed line, it is not one record in canonical form',
        at,
      );
    }
    const { seq, body, h, m, seal } = record;
    if (seq !== at || body['seq'] !== at) {
      const found = seq !== at ? seq : body['seq'];
      fail(
        'sequence',
        `sequence mismatch, found seq ${printable(found)}: a record is missing, repeated or out of order`,
        at,
      );
    }
    if (body['v'] !== 1) {
      fail('format', `unknown record version ${printable(body['v'])}`, at);
    }
    if (!hexEqual(h, chainHash(prevH, body))) {
      fail(
        'hash-chain',
        'hash chain mismatch, the record was changed or records before it were removed',
        at,
      );
    }
    if (at === 0) {
      checkGenesis(body, publicKey, secret);
      ledger = body['ledger'] as string;
      ({ previous } = body as { previous?: typeof previous });
      if (options.previous) {
        previous = await checkLink(previous, options.previous);
      }
      anchors =
        options.checkpoints &&
        (await Anchors.load(options.checkpoints, ledger));
    }
    if (body['ledger'] !== ledger) {
      fail('ledger', 'ledger mismatch, the record is from another ledger', at);
    }
    if (seal !== undefined) {
      if (!verifySeal(sealPreimage(ledger, seq, h), seal, publicKey)) {
        fail('seal', 'seal mismatch, it is not by the given public key', at);
      }
      seals++;
    }
    if (chainKey && !hexEqual(m, chainMac(chainKey, prevM, body))) {
      fail(
        'keyed-chain',
        'keyed chain mismatch, the record was not written with the given secret',
        at,
      );
    }

    if (anchors?.matches(record, publicKey)) anchoredSeq = seq;
    if (h === expectedHead) anchoredSeq = expectedHeadSeq = seq;

    // The record is authentic from here on. Can this version read it?
    const { knownKind, bad, unknownFields: fields } = readBody(body);
    if (!knownKind && !options.allowUnknownKinds) {
      fail(
        'unknown-kind',
        `unknown record kind ${printable(body['kind'])}`,
        at,
      );
    }
    if (bad !== undefined || (at > 0 && body['kind'] === 'genesis')) {
      fail(
        'format',
        bad === undefined
          ? 'a second genesis record'
          : `format mismatch, the field "${bad}" is missing or malformed`,
        at,
      );
    }
    if (knownKind) {
      tally.add(seq, body as unknown as KnownBody);
    } else {
      const kind = body['kind'] as string;
      unknownKinds.set(kind, (unknownKinds.get(kind) ?? 0) + 1);
    }
    for (const name of fields) {
      if (unknownFields.size < MAX_NAMED_FIELDS) unknownFields.add(name);
    }
    if (knownKind) payloads?.compare(seq, body);

    prevH = h;
    prevM = m;
    sealed = seal !== undefined;
  }

  const lastSeq = next - 1;
  if (next === 0) {
    fail(
      'truncated',
      'the file is empty, and a trail starts with a genesis record',
    );
  }
  if (!sealed) {
    fail(
      'truncated',
      'the last record has no seal, so the file was cut inside a commit',
      lastSeq,
    );
  }
  anchors?.finish(lastSeq, publicKey);
  if (expectedHead !== undefined && expectedHeadSeq === undefined) {
    fail(
      'expected-head',
      `the file ends at seq ${lastSeq}, and no record in it has the expected head`,
    );
  }
  // A kind or field that is not understood may be what names a payload.
  payloads?.finish(unknownKinds.size > 0 || unknownFields.size > 0);

  return {
    ledger,
    format: 't1',
    publicKeyFingerprint: publicKeyFingerprint(publicKey),
    records: next,
    seals,
    lastSeq,
    ...(anchoredSeq !== undefined && { anchoredSeq }),
    ...(anchors && { checkpoints: anchors.summary }),
    ...(expectedHeadSeq !== undefined && { expectedHeadSeq }),
    keyedChainChecked: chainKey !== undefined,
    ...(previous && { previous }),
    ...(payloads && { payloads: payloads.summary }),
    unknownKinds: Object.fromEntries(unknownKinds),
    unknownFields: [...unknownFields],
    ...tally.counts(),
  };
}

function checkGenesis(
  body: Record<string, unknown>,
  publicKey: KeyObject,
  secret: Uint8Array | undefined,
): void {
  if (body['kind'] !== 'genesis') {
    fail('format', 'the first record is not a genesis record', 0);
  }
  if (body['format'] !== 't1') {
    fail('format', `unknown trail format ${printable(body['format'])}`, 0);
  }
  const { bad } = readBody(body);
  if (bad !== undefined) {
    fail(
      'format',
      `format mismatch, the field "${bad}" is missing or malformed`,
      0,
    );
  }
  if (body['publicKeyFingerprint'] !== publicKeyFingerprint(publicKey)) {
    fail(
      'public-key',
      'public key mismatch, the ledger was started with another key pair',
      0,
    );
  }
  if (secret && body['keyId'] !== keyIdOf(secret)) {
    fail(
      'secret',
      'secret mismatch, the ledger was started with another one',
      0,
    );
  }
}

/**
 * Finds the record that a link names in the export of the older ledger. The
 * hash of that record covers everything before it, so the older ledger needs
 * no key here. Who sealed it is for a check of its own.
 */
async function checkLink(
  link: TrailReport['previous'],
  records: Exported<LedgerRecord>,
): Promise<NonNullable<TrailReport['previous']>> {
  if (link === undefined) {
    fail(
      'previous',
      'a previous trail was given, and this ledger did not replace another one',
      0,
    );
  }
  let next = 0;
  let prev = '';
  for await (const line of records) {
    const at = next++;
    if (at > link.seq) continue;
    const record = readRecord(line);
    if (
      record?.seq !== at ||
      record.body['ledger'] !== link.ledger ||
      !hexEqual(record.h, chainHash(prev, record.body)) ||
      (at === link.seq && record.h !== link.h)
    ) {
      fail(
        'previous',
        `the given previous trail is not the one that this ledger links to, or it was changed (at its seq ${at})`,
        0,
      );
    }
    prev = record.h;
  }
  if (next <= link.seq) {
    fail(
      'previous',
      `the given previous trail has ${next} records, and this ledger links to its seq ${link.seq}`,
      0,
    );
  }
  return { ...link, linked: { linesAfter: next - link.seq - 1 } };
}

/** The given checkpoints of one ledger, each until its record comes by. */
class Anchors {
  readonly summary = { newestSeq: -1, unreadable: 0, otherLedgers: 0 };
  readonly #ledger: string;
  readonly #open = new Map<number, { h: string; seal: string }>();

  private constructor(ledger: string) {
    this.#ledger = ledger;
  }

  /**
   * Accepts any order, repeated lines and gaps. A crash can leave a line cut
   * short, so a line that is no checkpoint is counted and not used. A state
   * directory keeps one file for all its ledgers, so others are counted too.
   */
  static async load(
    lines: Exported<Checkpoint>,
    ledger: string,
  ): Promise<Anchors> {
    const anchors = new Anchors(ledger);
    const { summary } = anchors;
    for await (const line of lines) {
      const checkpoint = readCheckpoint(line);
      if (checkpoint === undefined) summary.unreadable++;
      else if (checkpoint.ledger !== ledger) summary.otherLedgers++;
      else anchors.#add(checkpoint);
    }
    if (summary.newestSeq === -1) {
      fail(
        'checkpoint',
        `none of the given checkpoints is for ledger ${ledger} (${summary.otherLedgers} for other ledgers, ${summary.unreadable} not readable)`,
      );
    }
    return anchors;
  }

  #add({ seq, h, seal }: Checkpoint): void {
    const earlier = this.#open.get(seq);
    if (earlier && (earlier.h !== h || earlier.seal !== seal)) {
      fail('checkpoint', `two of the given checkpoints for seq ${seq} differ`);
    }
    this.#open.set(seq, { h, seal });
    this.summary.newestSeq = Math.max(this.summary.newestSeq, seq);
  }

  /** Whether a checkpoint fixes this record. A different one is a failure. */
  matches({ seq, h, seal }: LedgerRecord, publicKey: KeyObject): boolean {
    const checkpoint = this.#open.get(seq);
    if (checkpoint === undefined) return false;
    this.#open.delete(seq);
    if (checkpoint.seal !== seal)
      this.#assertSealed(seq, checkpoint, publicKey);
    if (checkpoint.h !== h) {
      fail(
        'checkpoint',
        'checkpoint mismatch, the trail was rewritten after an outside checkpoint of this record was made',
        seq,
      );
    }
    return true;
  }

  finish(lastSeq: number, publicKey: KeyObject): void {
    const { newestSeq } = this.summary;
    const beyond = this.#open.get(newestSeq);
    if (beyond === undefined) return;
    this.#assertSealed(newestSeq, beyond, publicKey);
    fail(
      'truncated',
      `the file ends at seq ${lastSeq}, and an outside checkpoint names seq ${newestSeq}`,
    );
  }

  #assertSealed(
    seq: number,
    { h, seal }: { h: string; seal: string },
    publicKey: KeyObject,
  ): void {
    if (!verifySeal(sealPreimage(this.#ledger, seq, h), seal, publicKey)) {
      fail(
        'checkpoint',
        `the given checkpoint for seq ${seq} is not sealed with the given public key`,
      );
    }
  }
}

/**
 * The given payloads, each reduced to its commitment as it is read, so that no
 * value is kept.
 */
class PayloadCheck {
  readonly summary = {
    matched: 0,
    notCheckable: 0,
    notCheckableActions: [] as string[],
    unnamed: 0,
  };
  /** By part and action. `commitment` is `undefined` without a key. */
  readonly #given = new Map<
    string,
    { commitment: string | undefined; named: boolean }
  >();

  static async load(lines: Exported<ExportedPayload>): Promise<PayloadCheck> {
    const check = new PayloadCheck();
    let number = 0;
    for await (const line of lines) {
      number++;
      const payload = readPayload(line);
      if (payload === undefined) {
        fail(
          'payload-file',
          `line ${number} of the payload file is not one payload in canonical form`,
        );
      }
      const { actionId, part, key, value } = payload;
      const id = payloadId(part, actionId);
      const commitment =
        key && payloadCommitment(Buffer.from(key, 'hex'), part, value);
      const earlier = check.#given.get(id);
      if (earlier && earlier.commitment !== commitment) {
        fail(
          'payload-file',
          `line ${number} of the payload file differs from an earlier line for the same payload`,
        );
      }
      check.#given.set(id, { commitment, named: false });
    }
    return check;
  }

  compare(seq: number, body: Record<string, unknown>): void {
    for (const { part, commitment } of commitmentsOf(body)) {
      const actionId = body['actionId'] as string;
      const given = this.#given.get(payloadId(part, actionId));
      if (given) given.named = true;
      if (given?.commitment === undefined) {
        this.#notCheckable(actionId);
      } else if (hexEqual(commitment, given.commitment)) {
        this.summary.matched++;
      } else {
        fail(
          'payload',
          `payload mismatch, the given ${part} of action ${printable(actionId)} is not what was recorded`,
          seq,
        );
      }
    }
  }

  /** A payload that no record names would pass for a checked one. */
  finish(tolerate: boolean): void {
    for (const [id, { named }] of this.#given) {
      if (named) continue;
      if (tolerate) {
        this.summary.unnamed++;
        continue;
      }
      const [part, actionId] = splitPayloadId(id);
      fail(
        'payload',
        `payload mismatch, no record names the given ${part} of action ${printable(actionId)}`,
      );
    }
  }

  #notCheckable(actionId: string): void {
    const { notCheckableActions: actions } = this.summary;
    this.summary.notCheckable++;
    if (actions.length < MAX_NAMED_ACTIONS && !actions.includes(actionId)) {
      actions.push(actionId);
    }
  }
}

const payloadId = (part: PayloadPart, actionId: string) =>
  `${part} ${actionId}`;

function splitPayloadId(id: string): [part: string, actionId: string] {
  const space = id.indexOf(' ');
  return [id.slice(0, space), id.slice(space + 1)];
}

/**
 * A value from a file, safe to print. A name that could be mistaken for the
 * words around it is quoted, every character outside printable ASCII is
 * escaped, and a long value is cut.
 */
export function printable(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === undefined) return 'none';
  if (/^[\w.:/-]{1,80}$/.test(text)) return text;
  const cut = text.length > 80 ? `${text.slice(0, 80)}...` : text;
  return JSON.stringify(cut).replace(
    /[^\x20-\x7e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}
