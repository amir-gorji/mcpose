import { userInfo } from 'node:os';
import { parseArgs } from 'node:util';
import { loadKeys } from '../keys.js';
import { openLedger } from '../ledger/store.js';
import { type CliOutput, UsageError } from '../output.js';
import { activatePolicy } from '../policy/activate.js';
import { loadPolicy, policyDigest } from '../policy/load.js';
import { stateDirectory } from '../state.js';

/** `policy activate [--check] [--state <dir>]` */
export function policyCommand(args: string[], output: CliOutput): void {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { check: { type: 'boolean' }, state: { type: 'string' } },
  });
  if (positionals.length !== 1 || positionals[0] !== 'activate') {
    throw new UsageError('the policy command has one form: policy activate');
  }

  const stateDir = stateDirectory(values.state, process.env);
  const policy = loadPolicy(stateDir);
  if (values.check) {
    output.stdout(
      `policy.json is valid, and nothing was activated (digest ${policyDigest(policy)})\n`,
    );
    return;
  }

  const keys = loadKeys({ stateDir, env: process.env });
  const ledger = openLedger({ stateDir, keys });
  try {
    const { digest, voided } = activatePolicy(policy, ledger, operator());
    output.stdout(
      `the policy is active in ${policy.mode} mode (digest ${digest}, pending holds voided: ${voided})\n`,
    );
  } finally {
    ledger.close();
  }
}

/** The operating-system user, as the trail names an operator. */
function operator(): `os:${string}` {
  try {
    return `os:${userInfo().username}`;
  } catch {
    // The user has no account entry, which is common in a container.
    return `os:#${process.getuid?.() ?? 'unknown'}`;
  }
}
