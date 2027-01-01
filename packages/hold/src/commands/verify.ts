import { type Command, parseCommandLine, UsageError } from '../command.js';
import { loadPublicKey, loadSecret } from '../keys.js';
import { readLines } from '../lines.js';
import type { OpenAction } from '../tally.js';
import {
  printable,
  type TrailReport,
  verifyTrail,
  type VerifyResult,
} from '../verify.js';

const MIB = 1024 * 1024;
/** Far above any real record, and low enough to hold in memory. */
const MAX_RECORD_BYTES = 16 * MIB;
/** A payload is a whole argument object or a whole tool result. */
const MAX_PAYLOAD_BYTES = 64 * MIB;
const MAX_LISTED = 10;

const NOT_COVERED = row(
  'not covered',
  'traffic that did not pass through this wrapper',
);

/** Checks an exported trail offline. Exit code 0 only when it verifies. */
export const verifyCommand: Command = async (args, output) => {
  const { values, positionals } = parseCommandLine(args, {
    'public-key': { type: 'string' },
    'secret-file': { type: 'string' },
    checkpoints: { type: 'string' },
    'expect-head': { type: 'string' },
    payloads: { type: 'string' },
    previous: { type: 'string' },
  });
  const [file, ...others] = positionals;
  if (file === undefined || others.length > 0) {
    throw new UsageError('verify takes one file');
  }
  if (values['public-key'] === undefined) {
    throw new UsageError('verify needs --public-key <file>');
  }
  const expectedHead = values['expect-head'];
  if (expectedHead !== undefined && !/^[0-9a-f]{64}$/.test(expectedHead)) {
    throw new UsageError(
      '--expect-head takes the "h" of a record, 64 lowercase hex characters',
    );
  }

  const result = await verifyTrail(readLines(file, MAX_RECORD_BYTES), {
    publicKey: loadPublicKey(values['public-key']),
    ...(values['secret-file'] !== undefined && {
      secret: loadSecret(values['secret-file']),
    }),
    ...(values.checkpoints !== undefined && {
      checkpoints: readLines(values.checkpoints, MAX_RECORD_BYTES),
    }),
    ...(expectedHead !== undefined && { expectedHead }),
    ...(values.previous !== undefined && {
      previous: readLines(values.previous, MAX_RECORD_BYTES),
    }),
    ...(values.payloads !== undefined && {
      payloads: readLines(values.payloads, MAX_PAYLOAD_BYTES),
    }),
  });
  await output.stdout(`${formatResult(result).join('\n')}\n`);
  return result.ok ? 0 : 1;
};

/**
 * The lines to print. A trail that fails gets no counts, because nothing
 * vouches for them.
 */
function formatResult(result: VerifyResult): string[] {
  if (result.ok) return formatReport(result.report);
  return [NOT_COVERED, row('result', resultText(result))];
}

/** The line that says whether the trail verifies, and up to where. */
export function resultText(result: VerifyResult): string {
  if (result.ok) {
    return verifiedText(result.report.lastSeq, result.report.anchoredSeq);
  }
  return `${failedText(result)}: ${result.failure.message}`;
}

/** The same without anything that came from the file. */
export const failedText = ({
  failure: { seq },
}: Extract<VerifyResult, { ok: false }>): string =>
  seq === undefined ? 'FAILED' : `FAILED at seq ${seq}`;

function formatReport(report: TrailReport): string[] {
  const { calls, holds, lastSeq, anchoredSeq } = report;
  const { approved } = holds;
  const approvals = sum(Object.values(approved));
  const relayed = approved['client-relayed'];
  const open = [
    ...listed(report.unresolved, 'unknown outcome', ', needs resolve'),
    ...listed(report.openIntents, 'intent without an outcome', ''),
  ];

  return [
    row('ledger', `${report.ledger}   format ${report.format}`),
    row('public key', `sha256 ${report.publicKeyFingerprint}`),
    ...previousRows(report),
    row('records', `${n(report.records)}     sealed through seq ${lastSeq}`),
    row('checkpoint', checkpointText(report)),
    ...(report.expectedHeadSeq === undefined
      ? []
      : [
          row(
            'head',
            `expected head is seq ${report.expectedHeadSeq}, matches`,
          ),
        ]),
    row(
      'chain',
      `ok        hash chain and ${n(report.seals)} ${report.seals === 1 ? 'seal' : 'seals'} verified with the public key`,
    ),
    row(
      'keyed chain',
      report.keyedChainChecked
        ? 'ok        checked with the secret'
        : 'not checked (no secret given)',
    ),
    row('payloads', payloadText(report)),
    row(
      'calls',
      `${n(calls.changing)} changing, ${n(calls.reads)} reads, ${n(calls.refused)} refused${optional(calls.observed, 'of them in observe mode')}`,
    ),
    row(
      'holds',
      `${n(holds.opened)} opened: ${n(approvals)} approved (${n(approved['separate-principal'])} separate-principal, ${n(approved['same-user'])} same-user${optional(relayed, 'client-relayed')}), ${n(holds.declined)} declined, ${n(holds.expired)} expired${optional(holds.voided, 'voided')}${optional(holds.pending, 'pending')}`,
    ),
    ...(open.length === 0 ? ['none'] : open).map((text) => row('open', text)),
    row(
      'settled',
      `${counted(report.settledByDeadline, 'action')} settled unknown by deadline, ${n(report.resolved)} resolved`,
    ),
    row(
      'conflicts',
      `${n(report.conflicts)}, late answers ${n(report.lateAnswers)}`,
    ),
    ...warnings(report).map((text) => row('warning', text)),
    row(
      'not checked',
      "authorization digests, the writer's clock, and the ledger's state tables",
    ),
    row(
      'relies on',
      `the public key being the operator's${anchoredSeq === undefined ? '' : ', and the checkpoint or head having been kept outside the ledger'}`,
    ),
    NOT_COVERED,
    row('result', verifiedText(lastSeq, anchoredSeq)),
  ];
}

/** The ledger that this one replaced, and on what terms. */
function previousRows({ previous }: TrailReport): string[] {
  if (!previous) return [];
  const { ledger, seq, operator, reason, limits, carried, linked } = previous;
  const terms = [
    limits === 'reset' ? 'limits reset to zero' : 'limits used up at first',
    ...(carried === undefined
      ? []
      : [`${counted(carried, 'unknown outcome')} carried over`]),
  ];
  return [
    row('previous', `${ledger} up to seq ${seq}, ${terms.join(', ')}`),
    row('replaced', `by ${printable(operator)}, reason ${printable(reason)}`),
    row(
      'link',
      linked
        ? `ok        the given previous trail has seq ${seq} as linked`
        : 'not checked (no previous trail given)',
    ),
  ];
}

/** Never says more than what an outside value or the file itself proves. */
function verifiedText(
  lastSeq: number,
  anchoredSeq: number | undefined,
): string {
  if (anchoredSeq === undefined) {
    return `VERIFIED up to seq ${lastSeq}, as far as this file goes`;
  }
  return anchoredSeq === lastSeq
    ? `VERIFIED up to seq ${lastSeq}`
    : `VERIFIED up to seq ${anchoredSeq}, and from there to seq ${lastSeq} only as far as this file goes`;
}

function warnings(report: TrailReport): string[] {
  const { anchoredSeq, lastSeq, checkpoints, payloads } = report;
  const found: string[] = [];
  const { complete, linked } = report.previous ?? {};
  if (complete === false) {
    found.push(
      'the previous ledger did not verify to its end when it was replaced, so calls and unknown outcomes in it may be lost',
    );
  }
  if (linked && linked.linesAfter > 0) {
    found.push(
      `${counted(linked.linesAfter, 'line')} of the previous trail after the link, for which nothing here vouches`,
    );
  }
  if (anchoredSeq === undefined) {
    found.push(
      'no outside checkpoint given: removal of the newest records cannot be detected',
    );
  } else if (anchoredSeq < lastSeq) {
    found.push(
      `nothing from outside fixes the records after seq ${anchoredSeq}: removal of the newest records cannot be detected`,
    );
  }
  if (checkpoints && checkpoints.unreadable > 0) {
    found.push(
      `${counted(checkpoints.unreadable, 'line')} of the checkpoint file could not be read, so a newer checkpoint may be missing`,
    );
  }
  if (checkpoints && checkpoints.otherLedgers > 0) {
    found.push(
      `${counted(checkpoints.otherLedgers, 'checkpoint')} of other ledgers not used`,
    );
  }
  if (report.irregular > 0) {
    found.push(
      `${counted(report.irregular, 'record')} settled or resolved an action that was not open`,
    );
  }
  if (report.unknownFields.length > 0) {
    found.push(
      `fields that this version does not know: ${report.unknownFields.map(printable).join(', ')}`,
    );
  }
  if (payloads && payloads.unnamed > 0) {
    found.push(
      `${counted(payloads.unnamed, 'given payload')} not named by a field that this version knows`,
    );
  }
  return found;
}

function checkpointText({ checkpoints }: TrailReport): string {
  return checkpoints
    ? `newest outside checkpoint: seq ${checkpoints.newestSeq}, matches`
    : 'none given';
}

function payloadText({ payloads }: TrailReport): string {
  if (!payloads) return 'not checkable (no payload file given)';
  const { matched, notCheckable, notCheckableActions } = payloads;
  const text = `${counted(matched, 'commitment')} matched`;
  if (notCheckable === 0) return text;
  const names = notCheckableActions.map(printable).join(', ');
  return `${text}, ${n(notCheckable)} not checkable without a key or value (actions: ${names}${notCheckable > notCheckableActions.length ? ', ...' : ''})`;
}

function listed(actions: OpenAction[], what: string, then: string): string[] {
  const lines = actions
    .slice(0, MAX_LISTED)
    .map(
      ({ seq, actionId, tool }) =>
        `${what}: action ${printable(actionId)} (${printable(tool)}) at seq ${seq}${then}`,
    );
  const more = actions.length - lines.length;
  return more > 0 ? [...lines, `${what}: ${n(more)} more`] : lines;
}

function row(name: string, text: string): string {
  return `${name.padEnd(13)}${text}`;
}

const n = (count: number) => count.toLocaleString('en-US');
const counted = (count: number, what: string) =>
  `${n(count)} ${what}${count === 1 ? '' : 's'}`;
const optional = (count: number, what: string) =>
  count === 0 ? '' : `, ${n(count)} ${what}`;
const sum = (counts: number[]) => counts.reduce((a, b) => a + b, 0);
