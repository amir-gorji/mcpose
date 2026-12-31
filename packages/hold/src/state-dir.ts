import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

/** The directory given with `--state`, or the default one of this user. */
export function stateDirectory(
  given: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  if (given !== undefined) return resolve(given);
  const base = env['XDG_STATE_HOME'];
  // The XDG specification says to ignore a relative path.
  return join(
    base !== undefined && isAbsolute(base)
      ? base
      : join(homedir(), '.local', 'state'),
    'mcpose-hold',
  );
}

/** The state directory cannot be used for what was asked. */
class StateError extends Error {
  override name = 'StateError';
}

/** @throws StateError when a setup, or a part of one, is there already. */
export function assertNotSetUp(stateDir: string): void {
  for (const name of ['keys', 'ledger.db', 'policy.json']) {
    // A symbolic link that leads nowhere counts too.
    if (!lstatSync(join(stateDir, name), { throwIfNoEntry: false })) continue;
    throw new StateError(
      `${stateDir} already has ${name}, and nothing was changed. Use another directory with --state for another server.`,
    );
  }
}
