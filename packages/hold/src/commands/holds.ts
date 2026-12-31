import { type Command, parseCommandLine, UsageError } from '../command.js';
import type { OpenHold } from '../approval/open-holds.js';
import { localDesk } from '../approval/desk.js';
import { name } from '../approval/summary.js';
import { stateDirectory } from '../state-dir.js';

/** `holds [--state <dir>]` */
export const holdsCommand: Command = async (args, output, env) => {
  const { values, positionals } = parseCommandLine(args, {
    state: { type: 'string' },
  });
  if (positionals.length > 0) {
    throw new UsageError('holds takes no arguments, only options');
  }
  const desk = localDesk(stateDirectory(values.state, env), env);
  try {
    const holds = desk.list();
    await output.stdout(holds.length === 0 ? 'no open holds\n' : table(holds));
  } finally {
    desk.close();
  }
  return 0;
};

function table(holds: readonly OpenHold[]): string {
  const rows = [
    ['HOLD', 'TOOL', 'IDENTITY', 'OPENED', 'EXPIRES', 'STATE'],
    ...holds.map((hold) => [
      name(hold.holdId),
      name(hold.tool),
      `${name(hold.identity.iss)}/${name(hold.identity.sub)}`,
      time(hold.openedAt),
      time(hold.expiresAt),
      stateOf(hold),
    ]),
  ];
  const widths = rows[0]!.map((_, i) =>
    Math.max(...rows.map((row) => row[i]!.length)),
  );
  return rows
    .map((row) => `${row.map((c, i) => c.padEnd(widths[i]!)).join('  ')}`)
    .map((line) => `${line.trimEnd()}\n`)
    .join('');
}

const time = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

function stateOf({ state, clientWaiting }: OpenHold): string {
  if (state === 'approved') return 'approved, not used yet';
  return clientWaiting ? 'pending (client waiting)' : 'pending';
}
