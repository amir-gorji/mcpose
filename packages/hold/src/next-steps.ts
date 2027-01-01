import { basename, delimiter, dirname, join, sep } from 'node:path';
import { version } from './index.js';

/** One way to start this command, for a client and for a terminal. */
interface OwnCommand {
  /** A client can have another search path than the shell. */
  readonly config: readonly string[];
  readonly shell: readonly string[];
}

/** How to start this command again, given the script that runs now. */
export function ownCommand(
  script: string,
  env: NodeJS.ProcessEnv,
  node = process.execPath,
): OwnCommand {
  // The cache of npx can be emptied, so a path into it does not last. The
  // version stays the same, because the ledger may not suit another one.
  if (script.includes(`${sep}_npx${sep}`)) {
    const npx = ['npx', '-y', `@mcpose/hold@${version}`];
    return { config: npx, shell: npx };
  }
  const full = [node, script];
  const directory = dirname(script);
  const onPath =
    basename(script) === 'mcpose-hold' &&
    !directory.endsWith(join('node_modules', '.bin')) &&
    (env['PATH'] ?? '').split(delimiter).includes(directory);
  return { config: full, shell: onPath ? ['mcpose-hold'] : full };
}

/** What `init` prints. Each command in it can be pasted as it stands. */
export function nextSteps(options: {
  readonly stateDir: string;
  /** Whether a terminal finds that directory without being told. */
  readonly isDefaultState: boolean;
  readonly upstream: string;
  readonly toolCount: number;
  /** What follows `wrap --state <dir>` in the client's configuration. */
  readonly server: readonly string[];
  /** A sentence about environment variables in that configuration. */
  readonly environment: string;
  readonly own: OwnCommand;
}): string {
  const { stateDir, isDefaultState, upstream, toolCount, server, own } =
    options;
  const [command, ...before] = own.config;
  const args = [...before, 'wrap', '--state', stateDir, ...server];
  const shell = (...parts: string[]) =>
    [...own.shell, ...parts].map(quoted).join(' ');
  const state = isDefaultState ? [] : ['--state', stateDir];
  const publicKey = join(stateDir, 'keys', 'signing.pub');

  return `Created ${stateDir} with keys, a ledger and a draft policy.
The server offers ${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}. Every call is let through and recorded for now.

1. Put this in the configuration of your MCP client, in place of the entry
   for the server.${options.environment}

{
  "mcpServers": {
    ${JSON.stringify(upstream)}: {
      "command": ${JSON.stringify(command)},
      "args": [${args.map((arg) => JSON.stringify(arg)).join(', ')}]
    }
  }
}

2. Restart the client, let it call a tool, and see what was recorded:

   ${shell('export', ...state)} > trail.jsonl
   ${shell('verify', 'trail.jsonl', '--public-key', publicKey)}

   That public key is all that somebody else needs to check your trail.

3. Decide about each tool in ${join(stateDir, 'policy.json')}
   All of them start as "effect": "change" and "decision": "deny". Open one
   with "allow", and call it a "read" only if it changes nothing. Then run

   ${shell('policy', 'activate', ...state)}

   and restart the client. The command report says what it would have done.

4. When that is what you want, set "mode" to "enforce" and activate again.
   A closed tool is then neither offered nor called, and "ask" holds a call.
   The commands approver add and approvals serve let a named person answer it.
   As this user can run approve, the agent can too, so that is off by default.
`;
}

/** One word of a POSIX shell. */
function quoted(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word)
    ? word
    : `'${word.replaceAll("'", "'\\''")}'`;
}
