import { statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { type Command, parseCommandLine, splitAtServer } from '../command.js';
import { syncDirectory, writeDurably } from '../directory.js';
import { createKeys, loadKeys } from '../keys.js';
import { createLedger } from '../ledger/store.js';
import { nextSteps, ownCommand } from '../next-steps.js';
import { operator } from '../operator.js';
import { activatePolicy } from '../policy/activate.js';
import { draftPolicy } from '../policy/draft.js';
import { parsePolicy } from '../policy/load.js';
import { assertNotSetUp, stateDirectory } from '../state-dir.js';
import { quote } from '../text.js';
import {
  chooseServer,
  connectServer,
  SERVER_OPTIONS,
} from './server-options.js';

/**
 * `init [--state <dir>] [--identity <name>] [--upstream <name>] (-- <server
 * command> | --url <url>)`. The server is asked for its tools first, so when it does not
 * start, nothing was created and the same command can be run again.
 */
export const initCommand: Command = async (args, output, env) => {
  const { own, server: command } = splitAtServer(args);
  const { values, positionals } = parseCommandLine(own, {
    state: { type: 'string' },
    identity: { type: 'string', default: 'agent' },
    upstream: { type: 'string' },
    ...SERVER_OPTIONS,
  });
  const server = chooseServer('init', { values, positionals, command, env });
  const stateDir = stateDirectory(values.state, env);
  assertNotSetUp(stateDir);

  const diagnose = (text: string) =>
    void output.stderr(`mcpose-hold: ${text}\n`);
  const connection = await connectServer(server, env, diagnose);
  const tools = await connection.listTools().finally(() => connection.close());

  const upstream = values.upstream ?? nameFor(connection.server?.name);
  const { identity } = values;
  const { text, skipped } = draftPolicy({ identity, upstream, tools });
  const policy = parsePolicy(text);
  for (const name of skipped) {
    diagnose(
      `the tool ${quote(name.slice(0, 80))} is not in the draft, because a policy cannot hold its name. It counts as denied.`,
    );
  }

  createKeys(stateDir);
  const ledger = createLedger({ stateDir, keys: loadKeys({ stateDir, env }) });
  try {
    // Private, because it can come to hold the address of a webhook.
    writeDurably(join(stateDir, 'policy.json'), text, 0o600);
    syncDirectory(stateDir);
    activatePolicy(policy, ledger, operator());
  } finally {
    ledger.close();
  }

  await output.stdout(
    nextSteps({
      stateDir,
      isDefaultState: values.state === undefined,
      upstream,
      toolCount: tools.length,
      server:
        'http' in server
          ? server.args
          : ['--', ...server.command.map(fromAnywhere)],
      environment:
        'http' in server
          ? server.variables.length === 0
            ? ''
            : ` It also needs an "env" with ${server.variables.join(' and ')}.`
          : ' Variables that the server needs go into an "env" there.',
      own: ownCommand(process.argv[1] ?? '', env),
    }),
  );
  return 0;
};

/** The server's own name for itself, when it is plain enough for a label. */
function nameFor(reported: string | undefined): string {
  return reported !== undefined && /^[\w.-]{1,64}$/.test(reported)
    ? reported
    : 'upstream';
}

/**
 * A client starts the server in a directory of its own choice, so a relative
 * path is written in full. What only looks like a word is left alone, unless
 * it is the name of a file here.
 */
function fromAnywhere(word: string, index: number): string {
  if (isAbsolute(word)) return word;
  const isPath =
    /^\.{1,2}(?:[/\\]|$)/.test(word) ||
    (index > 0 && statSync(word, { throwIfNoEntry: false })?.isFile() === true);
  return isPath ? resolve(word) : word;
}
