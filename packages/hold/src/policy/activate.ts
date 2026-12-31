import { settleOverdue } from '../engine/recovery.js';
import { randomId } from '../ids.js';
import type { Ledger } from '../ledger/store.js';
import { policyDigest } from './load.js';
import { type Policy, PolicyError } from './schema.js';

const ACTIVE = 'active-policy-digest';

/**
 * Makes a policy the active one for every process on this ledger, and voids
 * the pending holds, which were opened under another one. An approved hold is
 * voided when a call next tries to use it.
 */
export function activatePolicy(
  policy: Policy,
  ledger: Ledger,
  operator: `os:${string}`,
): { digest: string; voided: number } {
  const digest = policyDigest(policy);
  return ledger.transaction((tx) => {
    settleOverdue(tx, Date.now(), randomId('w'));
    const previous = activeDigest(tx);
    const { at } = tx.append({
      kind: 'policy',
      policyDigest: digest,
      ...(previous !== undefined && {
        previousPolicyDigest: previous,
      }),
      activatedBy: operator,
    });
    tx.setMeta(ACTIVE, digest);

    const pending = tx.all(
      `SELECT h.hold_id, h.action_id, a.mode
         FROM holds h JOIN actions a ON a.action_id = h.action_id
        WHERE h.state = 'pending' ORDER BY h.opened_at, h.hold_id`,
    );
    for (const hold of pending) {
      const actionId = hold['action_id'] as string;
      const holdId = hold['hold_id'] as string;
      tx.append({
        kind: 'void',
        mode: hold['mode'] as Policy['mode'],
        actionId,
        holdId,
        cause: 'policy-changed',
      });
      tx.run("UPDATE holds SET state = 'voided' WHERE hold_id = ?", holdId);
      tx.run(
        "UPDATE actions SET state = 'voided', settled_at = ? WHERE action_id = ?",
        Date.parse(at),
        actionId,
      );
    }
    return { digest, voided: pending.length };
  });
}

/** The digest of the policy that is active on this ledger, if there is one. */
export function activeDigest(ledger: Pick<Ledger, 'get'>): string | undefined {
  const row = ledger.get('SELECT v FROM meta WHERE k = ?', ACTIVE);
  return row?.['v'] as string | undefined;
}

/**
 * Two wrappers must not enforce different policies without the ledger knowing,
 * so a wrapper starts only with the policy that is active.
 *
 * @throws PolicyError when another policy is active, or none.
 */
export function assertActive(
  policy: Policy,
  ledger: Pick<Ledger, 'get'>,
): void {
  const active = activeDigest(ledger);
  const digest = policyDigest(policy);
  if (active === digest) return;
  throw new PolicyError(
    `policy.json has the digest ${digest}, and ${
      active === undefined
        ? 'no policy is active'
        : `the active policy has ${active}`
    }. The file would be enforced here and nowhere else. To make it the active policy, run: mcpose-hold policy activate`,
  );
}
