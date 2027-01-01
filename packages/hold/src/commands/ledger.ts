import { type Command, parseCommandLine, UsageError } from '../command.js';
import { rotateLedger } from '../ledger/rotate.js';
import { operator } from '../operator.js';
import { MAX_NAME_LENGTH } from '../policy/schema.js';
import { stateDirectory } from '../state-dir.js';
import { printable } from '../verify.js';

/** `ledger rotate --reason <text> [--reset-limits] [--new-keys]` */
export const ledgerCommand: Command = async (args, output, env) => {
  const { values, positionals } = parseCommandLine(args, {
    reason: { type: 'string' },
    'reset-limits': { type: 'boolean', default: false },
    'new-keys': { type: 'boolean', default: false },
    state: { type: 'string' },
  });
  if (positionals.length !== 1 || positionals[0] !== 'rotate') {
    throw new UsageError('the ledger command has one form: ledger rotate');
  }
  const { reason } = values;
  if (
    reason === undefined ||
    reason.trim() === '' ||
    reason.length > MAX_NAME_LENGTH
  ) {
    throw new UsageError(
      `ledger rotate needs --reason <text>, with at most ${MAX_NAME_LENGTH} characters. It stays readable in the trail for good`,
    );
  }

  const resetLimits = values['reset-limits'];
  const { ledger, previous, complete, carried, policyKept, kept } =
    await rotateLedger({
      stateDir: stateDirectory(values.state, env),
      env,
      operator: operator(),
      reason,
      resetLimits,
      newKeys: values['new-keys'],
    });

  if (!complete) {
    output.stderr(
      `mcpose-hold: the old ledger does not verify after seq ${previous.seq}, and the new one says so. An unknown outcome in the lost part may be missing below. Look at the server before you go on.\n`,
    );
  }
  const lines = [
    `new ledger ${ledger}, linked to ${previous.ledger} at seq ${previous.seq}`,
    'the old files are kept as',
    ...kept.map((path) => `  ${path}`),
    resetLimits
      ? 'limits start at zero, and the first record says so'
      : 'limits count as used up until their window has passed once',
    'every call that changes something needs approval for one repeat window',
    `unknown outcomes carried over: ${carried.length}`,
    ...carried.map(
      ({ actionId, tool }) => `  ${printable(actionId)} (${printable(tool)})`,
    ),
    'holds did not carry over, approved or not',
    policyKept
      ? 'the active policy stays active'
      : 'no policy is active. Check policy.json, and run: mcpose-hold policy activate',
  ];
  await output.stdout(`${lines.join('\n')}\n`);
  return 0;
};
