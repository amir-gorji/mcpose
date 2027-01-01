import { announcingHolds } from '../approval/notify.js';
import { type Command, parseCommandLine, splitAtServer } from '../command.js';
import { loadKeys } from '../keys.js';
import { openLedger } from '../ledger/store.js';
import { runWrapper } from '../mcp/wrapper.js';
import { assertActive } from '../policy/activate.js';
import { CurrentPolicy } from '../policy/current.js';
import { loadPolicy } from '../policy/load.js';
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
    const reload = () => loadPolicy(stateDir);
    const current = new CurrentPolicy(policy, ledger, reload);
    await runWrapper({
      policy,
      reload,
      ledger: announcingHolds(ledger, {
        currentPolicy: () => current.get(),
        diagnose,
      }),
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
