import { userInfo } from 'node:os';
import { type Command, parseCommandLine, UsageError } from '../command.js';
import { loadKeys } from '../keys.js';
import { openLedger } from '../ledger/store.js';
import { activatePolicy } from '../policy/activate.js';
import { loadPolicy, policyDigest } from '../policy/load.js';
import { stateDirectory } from '../state-dir.js';

/** `policy activate [--check] [--state <dir>]` */
export const policyCommand: Command = async (args, output, env) => {
  const { values, positionals } = parseCommandLine(args, {
    check: { type: 'boolean' },
    state: { type: 'string' },
  });
  if (positionals.length !== 1 || positionals[0] !== 'activate') {
    throw new UsageError('the policy command has one form: policy activate');
  }

  const stateDir = stateDirectory(values.state, env);
  const policy = loadPolicy(stateDir);
  if (values.check) {
    await output.stdout(
      `policy.json is valid, and nothing was activated (digest ${policyDigest(policy)})\n`,
    );
    return 0;
  }

  const ledger = openLedger({ stateDir, keys: loadKeys({ stateDir, env }) });
  try {
    const { digest, voided } = activatePolicy(policy, ledger, operator());
    await output.stdout(
      `the policy is active in ${policy.mode} mode (digest ${digest}, pending holds voided: ${voided})\n`,
    );
  } finally {
    ledger.close();
  }
  return 0;
};

/** The operating-system user, as the trail names an operator. */
function operator(): `os:${string}` {
  try {
    return `os:${userInfo().username}`;
  } catch {
    // The user has no account entry, which is common in a container.
    return `os:#${process.getuid?.() ?? 'unknown'}`;
  }
}
