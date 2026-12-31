import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

/** The state directory: `--state`, or the default for this user. */
export function stateDirectory(
  option: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  if (option !== undefined) return resolve(option);
  // The XDG specification says to ignore a relative path.
  const base = env['XDG_STATE_HOME'];
  return join(
    base !== undefined && isAbsolute(base)
      ? base
      : join(homedir(), '.local', 'state'),
    'mcpose-hold',
  );
}
