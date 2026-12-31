import { type Command, parseCommandLine, UsageError } from '../command.js';
import { loadKeys } from '../keys.js';
import { openLedger } from '../ledger/store.js';
import { connectUpstream } from '../mcp/upstream.js';
import { runWrapper } from '../mcp/wrapper.js';
import { assertActive } from '../policy/activate.js';
import { loadPolicy } from '../policy/load.js';
import { stateDirectory } from '../state-dir.js';

/**
 * `wrap [--state <dir>] -- <server command>`. Standard output belongs to the
 * protocol, so everything else goes to standard error.
 */
export const wrapCommand: Command = async (args, output, env) => {
  const end = args.indexOf('--');
  const { values, positionals } = parseCommandLine(
    end === -1 ? args : args.slice(0, end),
    { state: { type: 'string' } },
  );
  const server = end === -1 ? [] : args.slice(end + 1);
  if (server.length === 0 || positionals.length > 0) {
    throw new UsageError('wrap takes the command of the server after --');
  }

  const stateDir = stateDirectory(values.state, env);
  const policy = loadPolicy(stateDir);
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
      reload: () => loadPolicy(stateDir),
      ledger,
      keys,
      connect: () => connectUpstream(server, env, diagnose),
      stopping: stopping.signal,
      diagnose,
    });
  } finally {
    process.off('SIGINT', stop).off('SIGTERM', stop);
    ledger.close();
  }
  return 0;
};
