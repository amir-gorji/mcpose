import { parseArgs } from 'node:util';
import { version } from './index.js';

const HELP = `Usage: mcpose-hold [options]

Experimental. No command is available yet, and nothing is enforced.

Options:
  --version  Print the version
  --help     Print this help
`;

export interface CliOutput {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** Runs the command line and returns the process exit code. */
export function main(args: string[], output: CliOutput): number {
  let values: { version?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      args,
      options: { version: { type: 'boolean' }, help: { type: 'boolean' } },
    }));
  } catch (error) {
    // parseArgs throws a TypeError that names the offending argument.
    output.stderr(`mcpose-hold: ${(error as Error).message}\n\n${HELP}`);
    return 2;
  }

  output.stdout(values.version ? `${version}\n` : HELP);
  return 0;
}
