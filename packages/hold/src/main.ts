import {
  type CliOutput,
  type Command,
  parseCommandLine,
  splitAtServer,
} from './command.js';
import { version } from './index.js';

const HELP = `Usage: mcpose-hold <command> [options]

Experimental. Calls can be recorded, refused, held and approved.

Commands:
  init (-- <server command> | --url <url>)
                   Set up a state directory for an MCP server
    --identity <name>        The name that records give to the agent
    --upstream <name>        The name that records give to the server
    --state <dir>            The state directory
  wrap (-- <server command> | --url <url>)
                   Run an MCP server behind the policy, and record its calls
    --state <dir>            The state directory
  init and wrap, for a server that runs already
    --url <url>                    Its address, https or on this machine
    --header-env <header>=<VAR>    Send a header, read from the environment
    --header-file <header>=<file>  Send a header, read from a private file
    --allow-insecure-upstream      Accept plain http to another machine
  policy activate  Validate policy.json and make it the active policy
    --check                  Only validate it
    --state <dir>            The state directory
  holds            List the calls that wait for approval
  approve <hold>   Show one held call, and approve exactly that call
    --yes                    Do not ask whether to approve it
  deny <hold>      Say no to one held call
    --all                    Say no to every one that waits
    --identity <name>        With --all, only to those of this agent
  holds, approve and deny
    --state <dir>            The state directory
    --url <url>              Or the approval endpoint, as a named approver
    --token-file <file>      The approver's token, in a private file
  approver add <id>
                   Print a new token once, and put its hash into policy.json
    --state <dir>            The state directory
  approvals serve  Run the approval endpoint, for approvers with a token
    --listen <address:port>  Default 127.0.0.1:7465
    --allow-insecure-listen  Accept an address that other machines can reach
    --allow-host <name>      A name that a reverse proxy passes on (repeatable)
    --state <dir>            The state directory
  resolve <action> (--succeeded | --failed) --note <text>
                   Record what happened to a call with an unknown outcome
    --list                   List these calls, without an action
    --state <dir>            The state directory
  ledger rotate --reason <text>
                   Start a new ledger that links to the old one, which is kept
    --reset-limits           Forget what counts against limits
    --new-keys               Create new keys too, and keep the old ones
    --state <dir>            The state directory
  report           Show what was called, what is open and how full limits are
    --since <duration>       Only calls that began in that time, such as 24h
    --json                   The same as JSON
    --share                  Instead, a card with counts and versions only
    --state <dir>            The state directory
  export           Write the trail to standard output as JSON Lines
    --with-payloads <file>   Also write arguments, results and their keys
    --ledger <file>          One that ledger rotate has replaced
    --state <dir>            The state directory
  verify <file>    Check an exported trail offline
    --public-key <file>      The operator's signing.pub (required)
    --checkpoints <file>     A checkpoints.jsonl kept outside the ledger
    --expect-head <h>        The "h" of a record, noted outside the ledger
    --previous <file>        The exported trail of the ledger it replaced
    --payloads <file>        The file from export --with-payloads
    --secret-file <file>     Also check the keyed chain

Options:
  --version  Print the version
  --help     Print this help

The state directory is $XDG_STATE_HOME/mcpose-hold by default.

Exit codes: 0 success, 1 verification or command failure,
2 usage or configuration error, 70 fatal ledger error
`;

/**
 * Loaded on use. What needs `node:sqlite` must not load for the others: a
 * machine that only verifies a file has no use for it, and the command filters
 * a warning that Node.js 22 prints when it loads.
 */
const COMMANDS = new Map<string, () => Promise<Command>>([
  ['init', async () => (await import('./commands/init.js')).initCommand],
  ['wrap', async () => (await import('./commands/wrap.js')).wrapCommand],
  ['policy', async () => (await import('./commands/policy.js')).policyCommand],
  ['holds', async () => (await import('./commands/holds.js')).holdsCommand],
  [
    'approve',
    async () => (await import('./commands/approve.js')).approveCommand,
  ],
  ['deny', async () => (await import('./commands/approve.js')).denyCommand],
  [
    'approver',
    async () => (await import('./commands/approver.js')).approverCommand,
  ],
  [
    'approvals',
    async () => (await import('./commands/approvals.js')).approvalsCommand,
  ],
  [
    'resolve',
    async () => (await import('./commands/resolve.js')).resolveCommand,
  ],
  ['ledger', async () => (await import('./commands/ledger.js')).ledgerCommand],
  ['report', async () => (await import('./commands/report.js')).reportCommand],
  ['export', async () => (await import('./commands/export.js')).exportCommand],
  ['verify', async () => (await import('./commands/verify.js')).verifyCommand],
]);

/** By name, because the class of a ledger error comes with `node:sqlite`. */
const EXIT_CODES = new Map([
  ['UsageError', 2],
  ['KeyError', 2],
  ['StateError', 2],
  ['PolicyError', 2],
  ['SummaryError', 1],
  ['EndpointError', 1],
  ['LedgerError', 1],
  ['LedgerBusy', 1],
  ['LedgerLowSpace', 1],
  ['LedgerDamaged', 1],
  ['LedgerFatal', 70],
  ['UpstreamError', 1],
]);

/**
 * Runs the command line and returns the process exit code. An error that no
 * command is expected to end with is a defect, and it is thrown.
 */
export async function main(
  args: string[],
  output: CliOutput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  try {
    const load = COMMANDS.get(args[0] ?? '');
    if (load && !splitAtServer(args).own.includes('--help')) {
      const command = await load();
      return await command(args.slice(1), output, env);
    }
    const { values } = parseCommandLine(
      load ? ['--help'] : args,
      { version: { type: 'boolean' }, help: { type: 'boolean' } },
      { allowPositionals: false },
    );
    await output.stdout(values.version ? `${version}\n` : HELP);
    return 0;
  } catch (error) {
    const { name, message, syscall } = error as NodeJS.ErrnoException;
    // A file that cannot be read or written has a system call in its error.
    const code =
      EXIT_CODES.get(name) ?? (syscall === undefined ? undefined : 1);
    if (code === undefined) throw error;
    const usage = name === 'UsageError' ? `\n${HELP}` : '';
    output.stderr(`mcpose-hold: ${message}\n${usage}`);
    return code;
  }
}
