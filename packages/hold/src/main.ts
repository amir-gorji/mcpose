import { parseArgs } from 'node:util';
import { type CliOutput, type Command, UsageError } from './command.js';
import { version } from './index.js';
import { KeyError } from './keys.js';

const HELP = `Usage: mcpose-hold [options]
       mcpose-hold <command> [options]

Experimental. Nothing is enforced yet.

Commands:
  export         Write the trail to standard output as JSON Lines
    --state <dir>            The state directory
    --with-payloads <file>   Also write arguments, results and their keys
  verify <file>  Check an exported trail offline
    --public-key <file>      The operator's signing.pub (required)
    --checkpoints <file>     A checkpoints.jsonl kept outside the ledger
    --expect-head <h>        The "h" of a record, noted outside the ledger
    --payloads <file>        The file from export --with-payloads
    --secret-file <file>     Also check the keyed chain

Options:
  --version  Print the version
  --help     Print this help

Exit codes: 0 success, 1 verification or command failure,
2 usage or configuration error, 70 fatal ledger error
`;

/**
 * Loaded on use: `export` needs `node:sqlite`, and a machine that only
 * verifies a file should not have to load it.
 */
const COMMANDS = new Map<string, () => Promise<Command>>([
  ['export', async () => (await import('./commands/export.js')).exportCommand],
  ['verify', async () => (await import('./commands/verify.js')).verifyCommand],
]);

/** Runs the command line and returns the process exit code. */
export async function main(
  args: string[],
  output: CliOutput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const load = COMMANDS.get(args[0] ?? '');
  if (load) {
    if (args.includes('--help')) {
      await output.stdout(HELP);
      return 0;
    }
    try {
      return await (
        await load()
      )(args.slice(1), output, env);
    } catch (error) {
      const { name, message } = error as Error;
      output.stderr(`mcpose-hold: ${message}\n`);
      if (error instanceof UsageError || error instanceof KeyError) return 2;
      return name === 'LedgerFatal' ? 70 : 1;
    }
  }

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

  await output.stdout(values.version ? `${version}\n` : HELP);
  return 0;
}
