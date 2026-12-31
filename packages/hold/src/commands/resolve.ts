import { type Command, parseCommandLine, UsageError } from '../command.js';
import {
  type OpenUnknown,
  openUnknowns,
  resolveUnknown,
} from '../engine/resolve.js';
import { loadKeys } from '../keys.js';
import { type Ledger, openLedger } from '../ledger/store.js';
import { operator } from '../operator.js';
import { assertActive } from '../policy/activate.js';
import { loadPolicy } from '../policy/load.js';
import { defaultsOf, parseDuration } from '../policy/schema.js';
import { stateDirectory } from '../state-dir.js';
import { printable } from '../verify.js';

/** `resolve <action> (--succeeded | --failed) --note <text>`, or `--list` */
export const resolveCommand: Command = async (args, output, env) => {
  const { values, positionals } = parseCommandLine(args, {
    succeeded: { type: 'boolean' },
    failed: { type: 'boolean' },
    note: { type: 'string' },
    list: { type: 'boolean' },
    state: { type: 'string' },
  });
  const { succeeded = false, failed = false, note, list } = values;
  const stateDir = stateDirectory(values.state, env);
  const open = () =>
    openLedger({ stateDir, keys: loadKeys({ stateDir, env }) });

  if (list) {
    if (positionals.length > 0 || succeeded || failed || note !== undefined) {
      throw new UsageError('resolve --list takes no action');
    }
    const unknowns = using(open(), (ledger) =>
      openUnknowns(ledger, Date.now()),
    );
    await output.stdout(tableOf(unknowns));
    return 0;
  }

  const [actionId, ...others] = positionals;
  if (actionId === undefined || others.length > 0) {
    throw new UsageError('resolve takes one action, or --list');
  }
  if (succeeded === failed) {
    throw new UsageError('resolve needs either --succeeded or --failed');
  }
  if (note === undefined || note.trim() === '') {
    throw new UsageError(
      'resolve needs --note <text>, which says how you know',
    );
  }

  const to = failed ? 'failed' : 'succeeded';
  const result = using(open(), (ledger) =>
    resolveUnknown(
      ledger,
      { actionId, to, note, by: operator() },
      {
        settleAfterMs: failed ? settleAfter(ledger, stateDir) : 0,
        now: Date.now(),
      },
    ),
  );
  if ('refused' in result) {
    output.stderr(`mcpose-hold: ${result.refused}\n`);
    return 1;
  }
  await output.stdout(`action ${actionId} is resolved as ${to}\n`);
  return 0;
};

function using<T>(ledger: Ledger, use: (ledger: Ledger) => T): T {
  try {
    return use(ledger);
  } finally {
    ledger.close();
  }
}

/** Only the active policy can say how long to wait. */
function settleAfter(ledger: Ledger, stateDir: string): number {
  const policy = loadPolicy(stateDir);
  assertActive(policy, ledger);
  return parseDuration(defaultsOf(policy).settleAfter)!;
}

function tableOf(unknowns: readonly OpenUnknown[]): string {
  if (unknowns.length === 0) return 'no call has an unknown outcome\n';
  const rows = [
    ['ACTION', 'TOOL', 'IDENTITY', 'UNKNOWN SINCE', 'DETAIL'],
    ...unknowns.map(({ actionId, tool, identity, since, detail }) => [
      actionId,
      printable(tool),
      printable(identity),
      new Date(since).toISOString(),
      detail,
    ]),
  ];
  const widths = rows[0]!.map((_, column) =>
    Math.max(...rows.map((row) => row[column]!.length)),
  );
  return rows
    .map((row) => row.map((cell, i) => cell.padEnd(widths[i]!)).join('  '))
    .map((line) => `${line.trimEnd()}\n`)
    .join('');
}
