import { type Command, parseCommandLine, splitAtServer } from '../command.js';
import { loadKeys } from '../keys.js';
import { openLedger } from '../ledger/store.js';
import { runWrapper } from '../mcp/wrapper.js';
import { assertActive } from '../policy/activate.js';
import { loadPolicy } from '../policy/load.js';
import { PolicyError } from '../policy/schema.js';
import { stateDirectory } from '../state-dir.js';
import {
  chooseServer,
  connectServer,
  SERVER_OPTIONS,
} from './server-options.js';

/**
 * `wrap [--state <dir>] (-- <server command> | --url <url>)`. Standard output belongs to the
 * protocol, so everything else goes to standard error.
 */
export const wrapCommand: Command = async (args, output, env) => {
  const { own, server: command } = splitAtServer(args);
  const { values, positionals } = parseCommandLine(own, {
    state: { type: 'string' },
    ...SERVER_OPTIONS,
  });
  const server = chooseServer('wrap', { values, positionals, command, env });

  const stateDir = stateDirectory(values.state, env);
  const policy = loadPolicy(stateDir);
  if (policy.mode !== 'observe') {
    throw new PolicyError(
      'policy.json /mode is "enforce", which wrap does not support yet. Calls would pass that the policy refuses. Set it to "observe" to record calls without deciding them.',
    );
  }

  const keys = loadKeys({ stateDir, env });
  const ledger = openLedger({ stateDir, keys });
  // Once only: a second signal ends the process at once.
  const stopping = new AbortController();
  const stop = () => stopping.abort();
  process.once('SIGINT', stop).once('SIGTERM', stop);
  try {
    assertActive(policy, ledger);
    const diagnose = (text: string) =>
      void output.stderr(`mcpose-hold: ${text}\n`);
    await runWrapper({
      policy,
      ledger,
      keys,
      connect: () => connectServer(server, env, diagnose),
      stopping: stopping.signal,
      diagnose,
    });
  } finally {
    process.off('SIGINT', stop).off('SIGTERM', stop);
    ledger.close();
  }
  return 0;
};
