import { canonicalJson } from '../canonical.js';
import {
  hmacHex,
  LABEL_H,
  LABEL_M,
  LABEL_PAYLOAD,
  LABEL_SEAL,
  sha256Hex,
} from '../digest.js';

// The trail format `t1` as ADR-0026 specifies it. The writer and the verifier
// both build every preimage here, so the two cannot drift.

/** A record as it is stored. Only the last one of a commit has a `seal`. */
export interface LedgerRecord {
  seq: number;
  body: Record<string, unknown>;
  h: string;
  m: string;
  seal?: string;
}

/** The position of a sealed record, to be kept outside the ledger. */
export interface Checkpoint {
  ledger: string;
  seq: number;
  h: string;
  seal: string;
  at: string;
}

/** The unkeyed chain. `prev` is the empty string for the first record. */
export function chainHash(prev: string, body: object): string {
  return sha256Hex(canonicalJson({ d: LABEL_H, prev, body }));
}

/** The keyed chain, under the subkey `chain`. */
export function chainMac(key: Uint8Array, prev: string, body: object): string {
  return hmacHex(key, canonicalJson({ d: LABEL_M, prev, body }));
}

/** What the seal of a commit signs. */
export function sealPreimage(ledger: string, seq: number, h: string): string {
  return canonicalJson({ d: LABEL_SEAL, ledger, seq, h });
}

export type PayloadPart =
  'arguments' | 'result' | 'late-result' | 'summary' | 'note';

/** The only trace of a payload in the trail, under the key of its action. */
export function payloadCommitment(
  actionKey: Uint8Array,
  part: PayloadPart,
  value: unknown,
): string {
  return hmacHex(actionKey, canonicalJson({ d: LABEL_PAYLOAD, part, value }));
}

type Check<T> = (value: unknown) => value is T;
type Checks = Record<string, Check<unknown>>;
type Checked<C> = C extends Check<infer T> ? T : never;
type Shape<Required extends Checks, Optional extends Checks> = {
  -readonly [F in keyof Required]: Checked<Required[F]>;
} & { -readonly [F in keyof Optional]?: Checked<Optional[F]> };

const matching =
  (pattern: RegExp): Check<string> =>
  (value): value is string =>
    typeof value === 'string' && pattern.test(value);

const oneOf =
  <const T extends string | number>(...values: T[]): Check<T> =>
  (value): value is T =>
    (values as unknown[]).includes(value);

/** An object with exactly these fields. */
const shape =
  <R extends Checks, O extends Checks>(
    required: R,
    optional: O,
  ): Check<Shape<R, O>> =>
  (value): value is Shape<R, O> =>
    typeof value === 'object' &&
    value !== null &&
    badField(value, required, optional) === undefined;

const text: Check<string> = (value): value is string =>
  typeof value === 'string';
const flag: Check<boolean> = (value): value is boolean =>
  typeof value === 'boolean';
const count: Check<number> = (value): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
/** A digest or a commitment, so that a value cannot stand in for one. */
const digest = matching(/^[0-9a-f]{64}$/);
const ledgerId = matching(/^[0-9a-f]{32}$/);
const operator = matching(/^os:./su);
const time: Check<string> = (value): value is string =>
  typeof value === 'string' &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString() === value;
/** Sorted by code unit and without repeats. */
const sortedTexts: Check<string[]> = (value): value is string[] =>
  Array.isArray(value) &&
  value.every(
    (item, i) => text(item) && (i === 0 || (value[i - 1] as string) < item),
  );

const mode = oneOf('observe', 'enforce');
const effect = oneOf('read', 'change');
const outcome = oneOf('succeeded', 'failed', 'not-sent', 'unknown');
const settled = oneOf('succeeded', 'failed');
const identity = shape({ iss: text, sub: text }, {});

const onAction = { mode, actionId: text };
const onCall = { ...onAction, identity, upstream: text, tool: text };
const onHold = { ...onAction, holdId: text };

/** Every record kind with its own fields (ADR-0026). */
const KINDS = {
  genesis: {
    required: {
      format: oneOf('t1'),
      keyId: digest,
      publicKeyFingerprint: digest,
    },
    optional: {
      previous: shape(
        {
          ledger: ledgerId,
          seq: count,
          h: digest,
          operator,
          reason: text,
          limits: oneOf('exhausted', 'reset'),
        },
        {},
      ),
    },
  },
  policy: {
    required: { policyDigest: digest, activatedBy: operator },
    optional: { previousPolicyDigest: digest },
  },
  start: {
    required: { mode, writer: text, packageVersion: text, upstream: text },
    optional: { upstreamServer: text },
  },
  read: {
    required: {
      ...onCall,
      result: oneOf('ok', 'error', 'no-answer'),
      argumentsCommitment: digest,
    },
    optional: { resultCommitment: digest },
  },
  refusal: {
    required: {
      ...onCall,
      ruleId: text,
      reason: text,
      policyDigest: digest,
      argumentsCommitment: digest,
    },
    optional: { holdId: text },
  },
  hold: {
    required: {
      ...onCall,
      holdId: text,
      effect,
      authorizationDigest: digest,
      ruleId: text,
      reason: text,
      policyDigest: digest,
      definitionDigest: digest,
      expiresAt: time,
      argumentsCommitment: digest,
      summaryCommitment: digest,
      rendererVersion: text,
    },
    optional: {},
  },
  approval: {
    required: {
      ...onHold,
      decision: oneOf('approve', 'deny'),
      approver: text,
      // `client-relayed` is reserved, and nothing may write it.
      channel: oneOf('separate-principal', 'same-user'),
    },
    optional: {},
  },
  void: { required: { ...onHold, cause: text }, optional: {} },
  intent: {
    required: {
      ...onCall,
      leg: oneOf(0),
      effect,
      decision: oneOf('allow', 'ask', 'deny'),
      ruleId: text,
      policyDigest: digest,
      definitionDigest: digest,
      stopEpoch: oneOf(0),
      deadline: time,
      writer: text,
      argumentsCommitment: digest,
    },
    optional: {
      holdId: text,
      authorizationDigest: digest,
      limitIds: sortedTexts,
    },
  },
  outcome: {
    required: { ...onAction, leg: oneOf(0), outcome, settledBy: text },
    optional: { detail: text, resultCommitment: digest },
  },
  resolution: {
    required: {
      ...onAction,
      to: settled,
      by: matching(/^(?:os:.|late-answer$)/su),
    },
    optional: { noteCommitment: digest },
  },
  'late-answer': {
    required: { ...onAction, observed: outcome },
    optional: { detail: text, resultCommitment: digest },
  },
  conflict: {
    required: {
      ...onAction,
      resolution: settled,
      observed: outcome,
      reservationRestored: flag,
    },
    optional: {},
  },
} satisfies Record<string, { required: Checks; optional: Checks }>;

type Kind = keyof typeof KINDS;
type Fields<K extends Kind> = { kind: K } & Shape<
  (typeof KINDS)[K]['required'],
  (typeof KINDS)[K]['optional']
>;

export type GenesisInput = Fields<'genesis'>;

/** The fields that a caller gives for a new record, one shape per kind. */
export type RecordInput = {
  [K in Exclude<Kind, 'genesis'>]: Fields<K>;
}[Exclude<Kind, 'genesis'>];

/**
 * Refuses a record with an unknown kind, or with a field that is missing,
 * unknown or malformed. What the trail holds in clear is therefore a closed
 * list, and an argument value cannot get into it by mistake.
 *
 * @throws TypeError that names the kind and the field, never a value.
 */
export function assertRecordInput(input: Record<string, unknown>): void {
  const { kind, ...fields } = input;
  if (typeof kind !== 'string' || !Object.hasOwn(KINDS, kind)) {
    throw new TypeError('the trail has no such record kind');
  }
  const { required, optional } = KINDS[kind as Kind];
  const bad =
    badField(fields, required, optional) ??
    (fields['outcome'] === 'unknown' && fields['detail'] === undefined
      ? 'detail'
      : undefined);
  if (bad !== undefined) {
    throw new TypeError(
      `the field "${bad}" of a record of kind "${kind}" is missing, malformed or not part of the format`,
    );
  }
}

/** The name of the first field that does not fit, if there is one. */
function badField(
  value: object,
  required: Checks,
  optional: Checks,
): string | undefined {
  const fields = new Map<string, unknown>(Object.entries(value));
  for (const [name, check] of Object.entries(required)) {
    if (!check(fields.get(name))) return name;
  }
  for (const [name, field] of fields) {
    if (Object.hasOwn(required, name)) continue;
    if (!Object.hasOwn(optional, name) || !optional[name]!(field)) return name;
  }
  return undefined;
}
