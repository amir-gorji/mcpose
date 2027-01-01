import { type Command, parseCommandLine, UsageError } from '../command.js';
import type { OpenHold } from '../approval/open-holds.js';
import { name } from '../approval/summary.js';
import { table } from '../table.js';
import { chooseDesk, DESK_OPTIONS } from './desk-options.js';

/** `holds [--state <dir> | --url <url> --token-file <file>]` */
export const holdsCommand: Command = async (args, output, env) => {
  const { values, positionals } = parseCommandLine(args, {
    ...DESK_OPTIONS,
  });
  if (positionals.length > 0) {
    throw new UsageError('holds takes no arguments, only options');
  }
  const desk = chooseDesk(values, env);
  try {
    const holds = await desk.list();
    await output.stdout(
      holds.length === 0 ? 'no open holds\n' : tableOf(holds),
    );
  } finally {
    desk.close();
  }
  return 0;
};

function tableOf(holds: readonly OpenHold[]): string {
  return table([
    ['HOLD', 'TOOL', 'IDENTITY', 'OPENED', 'EXPIRES', 'STATE'],
    ...holds.map((hold) => [
      name(hold.holdId),
      name(hold.tool),
      `${name(hold.identity.iss)}/${name(hold.identity.sub)}`,
      time(hold.openedAt),
      time(hold.expiresAt),
      stateOf(hold),
    ]),
  ]);
}

const time = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

function stateOf({ state, clientWaiting }: OpenHold): string {
  if (state === 'approved') return 'approved, not used yet';
  return clientWaiting ? 'pending (client waiting)' : 'pending';
}
