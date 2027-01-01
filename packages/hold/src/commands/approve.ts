import {
  type CliOutput,
  type Command,
  parseCommandLine,
  UsageError,
} from '../command.js';
import type { Answered } from '../approval/desk.js';
import { confirm } from '../confirm.js';
import { terminalSafe } from '../text.js';
import { chooseDesk, DESK_OPTIONS } from './desk-options.js';

/** `approve <hold> [--yes] [--state <dir> | --url <url> --token-file <file>]` */
export const approveCommand: Command = async (args, output, env) => {
  const { values, positionals } = parseCommandLine(args, {
    ...DESK_OPTIONS,
    yes: { type: 'boolean' },
  });
  const holdId = oneHold('approve', positionals);

  const desk = chooseDesk(values, env);
  try {
    const shown = await desk.show(holdId);
    if ('refused' in shown) return refuse(output, holdId, shown.refused);
    await output.stdout(terminalSafe(shown.summary));
    if (!values.yes && !(await confirm('Approve exactly this call?', output))) {
      output.stderr('mcpose-hold: not approved, and the hold is unchanged\n');
      return 1;
    }
    const answer = await desk.approve(holdId, shown);
    if ('refused' in answer) return refuse(output, holdId, answer.refused);
    await output.stdout(
      `approved by ${said(answer)}. It is sent when the client next asks, once.\n`,
    );
    return 0;
  } finally {
    desk.close();
  }
};

/** `deny (<hold> | --all [--identity <name>]) [--state <dir> | --url <url> --token-file <file>]` */
export const denyCommand: Command = async (args, output, env) => {
  const { values, positionals } = parseCommandLine(args, {
    ...DESK_OPTIONS,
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

  const desk = chooseDesk(values, env);
  try {
    if (holdId === undefined) {
      const answers = await desk.denyAll(identity);
      if (answers.length === 0) await output.stdout('no hold was pending\n');
      let code = 0;
      for (const answer of answers) {
        const { holdId } = answer;
        // Somebody else was quicker, which is not what was asked for.
        if ('refused' in answer) code = refuse(output, holdId, answer.refused);
        else {
          await output.stdout(
            terminalSafe(`${holdId} denied by ${said(answer)}\n`),
          );
        }
      }
      return code;
    }
    const answer = await desk.deny(holdId);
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

const said = ({ by }: Extract<Answered, { by: unknown }>): string =>
  terminalSafe(`${by.approver} over ${by.channel}`);
