import {
  type CliOutput,
  type Command,
  parseCommandLine,
  UsageError,
} from '../command.js';
import { type Desk, localDesk } from '../approval/desk.js';
import { confirm } from '../confirm.js';
import { stateDirectory } from '../state-dir.js';
import { terminalSafe } from '../text.js';

/** `approve <hold> [--yes] [--state <dir>]` */
export const approveCommand: Command = async (args, output, env) => {
  const { values, positionals } = parseCommandLine(args, {
    state: { type: 'string' },
    yes: { type: 'boolean' },
  });
  const holdId = oneHold('approve', positionals);

  const desk = localDesk(stateDirectory(values.state, env), env);
  try {
    const shown = desk.show(holdId);
    if ('refused' in shown) return refuse(output, holdId, shown.refused);
    await output.stdout(terminalSafe(shown.summary));
    if (!values.yes && !(await confirm('Approve exactly this call?', output))) {
      output.stderr('mcpose-hold: not approved, and the hold is unchanged\n');
      return 1;
    }
    const answer = desk.approve(holdId, shown);
    if ('refused' in answer) return refuse(output, holdId, answer.refused);
    await output.stdout(
      `approved by ${said(answer)}. It is sent when the client next asks, once.\n`,
    );
    return 0;
  } finally {
    desk.close();
  }
};

/** `deny (<hold> | --all [--identity <name>]) [--state <dir>]` */
export const denyCommand: Command = async (args, output, env) => {
  const { values, positionals } = parseCommandLine(args, {
    state: { type: 'string' },
    all: { type: 'boolean' },
    identity: { type: 'string' },
  });
  const { all = false, identity } = values;
  if (all ? positionals.length > 0 : identity !== undefined) {
    throw new UsageError(
      'deny takes one hold, or --all with or without --identity',
    );
  }
  const holdId = all ? undefined : oneHold('deny', positionals);

  const desk = localDesk(stateDirectory(values.state, env), env);
  try {
    if (holdId === undefined) {
      const { by, holdIds } = desk.denyAll(identity);
      await output.stdout(
        holdIds.length === 0
          ? 'no hold was pending\n'
          : `denied by ${said({ by })}: ${holdIds.map(terminalSafe).join(', ')}\n`,
      );
      return 0;
    }
    const answer = desk.deny(holdId);
    if ('refused' in answer) return refuse(output, holdId, answer.refused);
    await output.stdout(`denied by ${said(answer)}. It is not sent.\n`);
    return 0;
  } finally {
    desk.close();
  }
};

/** An id is easier to type in lower case, and it means the same. */
function oneHold(command: string, positionals: readonly string[]): string {
  const [holdId] = positionals;
  if (holdId === undefined || positionals.length > 1) {
    throw new UsageError(`${command} takes the id of one hold`);
  }
  return holdId.toUpperCase();
}

function refuse(output: CliOutput, holdId: string, why: string): number {
  output.stderr(terminalSafe(`mcpose-hold: ${holdId}: ${why}\n`));
  return 1;
}

const said = ({ by }: Pick<ReturnType<Desk['denyAll']>, 'by'>): string =>
  terminalSafe(`${by.approver} over ${by.channel}`);
