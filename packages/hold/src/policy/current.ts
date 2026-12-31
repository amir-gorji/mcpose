import type { Ledger } from '../ledger/store.js';
import { activeDigest, assertActive } from './activate.js';
import { policyDigest } from './load.js';
import type { Policy } from './schema.js';

/** A policy that is or was the active one. */
export interface LoadedPolicy {
  readonly policy: Policy;
  readonly digest: string;
}

/**
 * The policy that this process goes by. An operator can activate another one
 * at any time, so it is compared with the ledger before each use.
 */
export class CurrentPolicy {
  readonly #ledger: Pick<Ledger, 'get'>;
  readonly #reload: () => Policy;
  #loaded: LoadedPolicy;

  constructor(
    policy: Policy,
    ledger: Pick<Ledger, 'get'>,
    reload: () => Policy,
  ) {
    this.#ledger = ledger;
    this.#reload = reload;
    this.#loaded = { policy, digest: policyDigest(policy) };
  }

  /**
   * The active policy, read again from its file when it is another one now.
   *
   * @throws PolicyError when the file is not the active policy, or cannot be
   * used. Then nobody can tell what is open, and no call may be sent.
   */
  get(): LoadedPolicy {
    if (activeDigest(this.#ledger) !== this.#loaded.digest) {
      const policy = this.#reload();
      assertActive(policy, this.#ledger);
      this.#loaded = { policy, digest: policyDigest(policy) };
    }
    return this.#loaded;
  }
}
