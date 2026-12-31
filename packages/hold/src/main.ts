import { parseArgs } from 'node:util';
import { policyCommand } from './commands/policy.js';
import { version } from './index.js';
import { KeyError } from './keys.js';
import { LedgerError, LedgerFatal } from './ledger/store.js';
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

/** Runs the command line and returns the process exit code. */
export function main(args: string[], output: CliOutput): number {
  try {
    if (args[0] === 'policy') {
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
    const code = exitCode(error);
    if (code === undefined) throw error;
    const usage = isUsageError(error) ? `\n${HELP}` : '';
    output.stderr(`mcpose-hold: ${(error as Error).message}\n${usage}`);
    return code;
  }
}

/** Undefined for an error that no command is expected to end with. */
function exitCode(error: unknown): number | undefined {
  if (error instanceof LedgerFatal) return 70;
  if (error instanceof LedgerError) return 1;
  if (
    error instanceof PolicyError ||
    error instanceof KeyError ||
    isUsageError(error)
  ) {
    return 2;
  }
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
