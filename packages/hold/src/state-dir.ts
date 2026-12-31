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
