import { parseArgs } from 'node:util';
import { version } from './index.js';
import { KeyError } from './keys.js';
import { type CliOutput, UsageError } from './output.js';
import { PolicyError } from './policy/schema.js';

const HELP = `Usage: mcpose-hold <command> [options]

Experimental. A policy can be checked and activated, and nothing is enforced yet.

Commands:
  policy activate [--check]  Validate policy.json and make it the active policy.
                             With --check, only validate it.

Options:
  --state <dir>  The state directory, by default under $XDG_STATE_HOME/mcpose-hold
  --version      Print the version
  --help         Print this help
`;

/**
 * Runs the command line and returns the process exit code.
 *
 * What needs `node:sqlite` is loaded only by the commands that use it: Node.js
 * 22 prints a warning when it loads, and an older one does not have it.
 */
export async function main(args: string[], output: CliOutput): Promise<number> {
  try {
    if (args[0] === 'policy') {
      const { policyCommand } = await import('./commands/policy.js');
      policyCommand(args.slice(1), output);
      return 0;
    }
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { version: { type: 'boolean' }, help: { type: 'boolean' } },
    });
    if (positionals.length > 0) {
      throw new UsageError(`there is no command "${positionals[0]}"`);
    }
    output.stdout(values.version ? `${version}\n` : HELP);
    return 0;
  } catch (error) {
    const code = await exitCode(error);
    if (code === undefined) throw error;
    const usage = isUsageError(error) ? `\n${HELP}` : '';
    output.stderr(`mcpose-hold: ${(error as Error).message}\n${usage}`);
    return code;
  }
}

/** Undefined for an error that no command is expected to end with. */
async function exitCode(error: unknown): Promise<number | undefined> {
  if (
    error instanceof PolicyError ||
    error instanceof KeyError ||
    isUsageError(error)
  ) {
    return 2;
  }
  const { LedgerError, LedgerFatal } = await import('./ledger/store.js');
  if (error instanceof LedgerFatal) return 70;
  if (error instanceof LedgerError) return 1;
  return undefined;
}

function isUsageError(error: unknown): boolean {
  return (
    error instanceof UsageError ||
    // What parseArgs throws. Its message names the offending argument.
    String((error as { code?: unknown } | null)?.code).startsWith(
      'ERR_PARSE_ARGS_',
    )
  );
}
