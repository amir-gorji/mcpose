import { listen } from '../approval/listener.js';
import { type Command, parseCommandLine, UsageError } from '../command.js';
import { loadKeys } from '../keys.js';
import { openLedger } from '../ledger/store.js';
import { isLoopback } from '../loopback.js';
import { CurrentPolicy } from '../policy/current.js';
import { assertActive } from '../policy/activate.js';
import { loadPolicy } from '../policy/load.js';
import { stateDirectory } from '../state-dir.js';
import { terminalSafe } from '../text.js';

const INSECURE = '--allow-insecure-listen';

/**
 * `approvals serve [--listen <address:port>] [--allow-insecure-listen]
 * [--allow-host <name>]... [--state <dir>]`
 */
export const approvalsCommand: Command = async (args, output, env) => {
  const { values, positionals } = parseCommandLine(args, {
    state: { type: 'string' },
    listen: { type: 'string', default: '127.0.0.1:7465' },
    'allow-insecure-listen': { type: 'boolean', default: false },
    'allow-host': { type: 'string', multiple: true, default: [] },
  });
  if (positionals.length !== 1 || positionals[0] !== 'serve') {
    throw new UsageError('the approvals command has one form: approvals serve');
  }
  const { hostname, port } = parseListen(values.listen);
  const allowedHosts = values['allow-host'].map(parseHost);
  const diagnose = (text: string) =>
    void output.stderr(terminalSafe(`mcpose-hold: ${text}\n`));
  if (!isLoopback(hostname)) {
    if (!values['allow-insecure-listen']) {
      throw new UsageError(
        `--listen ${hostname} can be reached from other machines, and the endpoint has no TLS of its own. Listen on 127.0.0.1 behind a tunnel or a reverse proxy, or accept that with ${INSECURE}`,
      );
    }
    diagnose(
      `${hostname} can be reached from other machines, and the endpoint has no TLS of its own. Anyone on the way can read a token and use it. Put it behind a tunnel, a VPN or a reverse proxy that terminates TLS.`,
    );
  }

  const stateDir = stateDirectory(values.state, env);
  const policy = loadPolicy(stateDir);
  const ledger = openLedger({ stateDir, keys: loadKeys({ stateDir, env }) });
  let failure: Error | undefined;
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => (stop = resolve));
  // Once only: a second signal ends the process at once.
  process.once('SIGINT', stop).once('SIGTERM', stop);
  try {
    assertActive(policy, ledger);
    const current = new CurrentPolicy(policy, ledger, () =>
      loadPolicy(stateDir),
    );
    if (Object.keys(policy.approvers ?? {}).length === 0) {
      diagnose('the policy lists no approver yet. Add one with: approver add');
    }
    const listener = await listen({
      ledger,
      currentPolicy: () => current.get(),
      hostname,
      port,
      allowedHosts,
      stop: (error) => {
        failure = error;
        stop();
      },
      diagnose,
    });
    try {
      await output.stdout(`the approval endpoint is at ${listener.url}\n`);
      await stopped;
    } finally {
      await listener.close();
    }
    if (failure) throw failure;
  } finally {
    process.off('SIGINT', stop).off('SIGTERM', stop);
    ledger.close();
  }
  return 0;
};

/** Only an address is taken: a name could come to mean another one. */
function parseListen(given: string): { hostname: string; port: number } {
  const [, host = '', port = ''] =
    /^(localhost|[\d.]+|\[[\da-f:.]+\]):(\d{1,5})$/i.exec(given) ?? [];
  if (!URL.canParse(`http://${host}:${port}`)) {
    throw new UsageError(
      '--listen takes an address and a port, such as 127.0.0.1:7465 or [::1]:7465',
    );
  }
  const { hostname } = new URL(`http://${host}`);
  return {
    hostname: hostname === 'localhost' ? '127.0.0.1' : hostname,
    port: Number(port),
  };
}

function parseHost(given: string): string {
  if (!/^[\w.-]+$/.test(given) || !URL.canParse(`http://${given}`)) {
    throw new UsageError('--allow-host takes one host name, without a port');
  }
  return new URL(`http://${given}`).hostname;
}
