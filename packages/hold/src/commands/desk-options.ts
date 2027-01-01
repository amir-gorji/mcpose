import { type Desk, localDesk } from '../approval/desk.js';
import { remoteDesk } from '../approval/remote-desk.js';
import { UsageError } from '../command.js';
import { stateDirectory } from '../state-dir.js';

/** The options of `holds`, `approve` and `deny` that say where the holds are. */
export const DESK_OPTIONS = {
  state: { type: 'string' },
  url: { type: 'string' },
  'token-file': { type: 'string' },
} as const;

/** @throws UsageError unless the options name one place. */
export function chooseDesk(
  values: {
    readonly state?: string | undefined;
    readonly url?: string | undefined;
    readonly 'token-file'?: string | undefined;
  },
  env: NodeJS.ProcessEnv,
): Desk {
  const { state, url, 'token-file': tokenFile } = values;
  if (url === undefined && tokenFile === undefined) {
    return localDesk(stateDirectory(state, env), env);
  }
  if (url === undefined || tokenFile === undefined || state !== undefined) {
    throw new UsageError(
      '--url and --token-file belong together, and without --state',
    );
  }
  return remoteDesk(url, tokenFile);
}
