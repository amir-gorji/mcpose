import { Engine } from '../engine/engine.js';
import { version } from '../index.js';
import type { Keys } from '../keys.js';
import type { Ledger } from '../ledger/store.js';
import type { Policy } from '../policy/schema.js';
import { serveClient } from './server.js';
import { type Upstream, UpstreamError } from './upstream.js';

export interface WrapperOptions {
  readonly policy: Policy;
  /** Reads the policy file again, after another policy was activated. */
  readonly reload: () => Policy;
  readonly ledger: Ledger;
  readonly keys: Pick<Keys, 'subkey'>;
  readonly connect: () => Promise<Upstream>;
  /** Asks the wrapper to end as if the client had gone. */
  readonly stopping: AbortSignal;
  readonly diagnose: (text: string) => void;
}

/**
 * Stands between one client and one server until either is gone. A call that
 * was sent is waited for and recorded even when the client is not there any
 * more, so this can take as long as the upstream timeout to return.
 *
 * @throws UpstreamError when the server cannot be started or went away.
 * @throws LedgerError when the ledger could no longer be written.
 */
export async function runWrapper(options: WrapperOptions): Promise<void> {
  const { policy, reload, ledger, keys, connect, stopping, diagnose } = options;
  let failure: Error | undefined;
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => (stop = resolve));

  const upstream = await connect();
  try {
    const engine = new Engine({
      policy,
      reload,
      tools: upstream,
      ledger,
      keys,
      packageVersion: version,
      stop: (error) => {
        failure ??= error;
        stop();
      },
      diagnose,
    });
    engine.start(upstream.server?.name);
    const client = serveClient({
      upstream,
      upstreamName: policy.upstream,
      engine,
      diagnose,
    });
    stopping.addEventListener('abort', stop, { once: true });
    if (stopping.aborted) stop();
    void client.closed.then(stop);
    void upstream.closed.then(() => {
      failure ??= new UpstreamError('the server closed the connection');
      stop();
    });

    await stopped;
    // Fixed before the server is closed below, which is not a failure.
    const cause = failure;
    await client.finish();
    if (cause) throw cause;
  } finally {
    await upstream.close();
  }
}
