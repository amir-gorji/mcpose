import { createHash, createHmac, type KeyObject, verify } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalJson } from '@mcpose/audit';
import ts from 'typescript';
import { createKeys, type Keys, loadKeys } from '../keys.js';
import type { LedgerRecord, RecordInput } from '../ledger/format.js';
import type { Ledger } from '../ledger/store.js';

export const digestOf = (text: string) =>
  createHash('sha256').update(text).digest('hex');

export function newKeys(stateDir: string): Keys {
  createKeys(stateDir);
  return loadKeys({ stateDir, env: {} });
}

/** The digest of the call that a hold is for, as an approver is shown it. */
export const digestShown = (
  ledger: Pick<Ledger, 'get'>,
  holdId: string,
): string => {
  const hold = ledger.get(
    'SELECT authorization_digest FROM holds WHERE hold_id = ?',
    holdId,
  );
  return (hold?.['authorization_digest'] ?? '') as string;
};

export function checkpointLines(stateDir: string): unknown[] {
  return readFileSync(join(stateDir, 'checkpoints.jsonl'), 'utf8')
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line) as unknown);
}

const call = {
  mode: 'enforce',
  actionId: 'a-1',
  identity: { iss: 'local', sub: 'ops-agent' },
  upstream: 'infra',
  tool: 'volume_delete',
} as const;
const onHold = { mode: 'enforce', actionId: 'a-1', holdId: 'H-1' } as const;
const time = '2027-01-18T10:02:11.418Z';
const digest = digestOf('sample');

/** One valid record of every kind that a caller may append. */
export const samples = {
  policy: { kind: 'policy', policyDigest: digest, activatedBy: 'os:dana' },
  start: {
    kind: 'start',
    mode: 'observe',
    writer: 'w-1',
    packageVersion: '0.0.0',
    upstream: 'infra',
  },
  read: {
    kind: 'read',
    ...call,
    result: 'ok',
    argumentsCommitment: digest,
    resultCommitment: digest,
  },
  refusal: {
    kind: 'refusal',
    ...call,
    ruleId: 'builtin.low-space',
    reason: 'low-space',
    policyDigest: digest,
    argumentsCommitment: digest,
  },
  hold: {
    kind: 'hold',
    ...call,
    holdId: 'H-1',
    effect: 'change',
    authorizationDigest: digest,
    ruleId: 'tools.volume_delete',
    reason: 'the rule for this tool says ask',
    policyDigest: digest,
    definitionDigest: digest,
    expiresAt: time,
    argumentsCommitment: digest,
    summaryCommitment: digest,
    rendererVersion: '1',
  },
  approval: {
    kind: 'approval',
    ...onHold,
    decision: 'approve',
    approver: 'dana',
    channel: 'separate-principal',
  },
  void: { kind: 'void', ...onHold, cause: 'expired' },
  intent: {
    kind: 'intent',
    ...call,
    leg: 0,
    effect: 'change',
    decision: 'allow',
    ruleId: 'tools.volume_delete',
    policyDigest: digest,
    definitionDigest: digest,
    stopEpoch: 0,
    limitIds: ['a', 'b'],
    deadline: time,
    writer: 'w-1',
    argumentsCommitment: digest,
  },
  outcome: {
    kind: 'outcome',
    mode: 'enforce',
    actionId: 'a-1',
    leg: 0,
    outcome: 'unknown',
    detail: 'timeout',
    settledBy: 'w-1',
  },
  resolution: {
    kind: 'resolution',
    mode: 'enforce',
    actionId: 'a-1',
    to: 'failed',
    by: 'os:dana',
    noteCommitment: digest,
  },
  carried: {
    kind: 'carried',
    ...call,
    effect: 'change',
    policyDigest: digest,
    definitionDigest: digest,
    since: time,
    detail: 'timeout',
  },
  'late-answer': {
    kind: 'late-answer',
    mode: 'enforce',
    actionId: 'a-1',
    observed: 'succeeded',
  },
  conflict: {
    kind: 'conflict',
    mode: 'enforce',
    actionId: 'a-1',
    resolution: 'failed',
    observed: 'succeeded',
    reservationRestored: true,
  },
} satisfies { [K in RecordInput['kind']]: RecordInput & { kind: K } };

/**
 * Checks a whole trail from ADR-0026 alone, with none of the code under test:
 * the labels are written out and the serializer is the one of @mcpose/audit.
 * Returns the sequence numbers that carry a seal.
 */
export function checkTrail(
  records: Iterable<LedgerRecord>,
  publicKey: KeyObject,
  chainKey: Uint8Array,
): number[] {
  const sealed: number[] = [];
  let expected = 0;
  let prevH = '';
  let prevM = '';
  let ledger: unknown;
  let endsSealed = false;
  for (const { seq, body, h, m, seal } of records) {
    ledger ??= body['ledger'];
    const problems = Object.entries({
      seq: seq !== expected || body['seq'] !== seq,
      ledger: body['ledger'] !== ledger,
      h:
        h !==
        digestOf(canonicalJson({ d: 'mcpose-hold/t1/h', prev: prevH, body })),
      m:
        m !==
        createHmac('sha256', chainKey)
          .update(canonicalJson({ d: 'mcpose-hold/t1/m', prev: prevM, body }))
          .digest('hex'),
      seal:
        seal !== undefined &&
        !verify(
          null,
          Buffer.from(
            canonicalJson({ d: 'mcpose-hold/t1/seal', ledger, seq, h }),
          ),
          publicKey,
          Buffer.from(seal, 'base64'),
        ),
    }).filter(([, wrong]) => wrong);
    if (problems.length > 0) {
      throw new Error(`record ${seq}: ${problems.map(([n]) => n).join(', ')}`);
    }
    if (seal !== undefined) sealed.push(seq);
    endsSealed = seal !== undefined;
    expected++;
    prevH = h;
    prevM = m;
  }
  if (!endsSealed) throw new Error('the trail is empty or ends without a seal');
  return sealed;
}

/** Compiles the sources to `target`, so that a plain node process runs them. */
export function compileSources(target: string): void {
  const src = join(import.meta.dirname, '..');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'package.json'), '{"type":"module"}');
  for (const path of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!path.endsWith('.ts') || path.startsWith('__tests__')) continue;
    const { outputText } = ts.transpileModule(
      readFileSync(join(src, path), 'utf8'),
      {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
      },
    );
    const file = join(target, path.replace(/\.ts$/, '.js'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, outputText);
  }
}
