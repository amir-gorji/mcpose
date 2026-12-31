import { RENDERER_VERSION, renderSummary } from '../approval/summary.js';
import { hexEqual } from '../digest.js';
import { randomHoldId } from '../ids.js';
import type { LedgerTransaction } from '../ledger/store.js';
import {
  defaultsOf,
  entryOf,
  parseDuration,
  pendingCapOf,
} from '../policy/schema.js';
import { builtin, type DecidedCall, onCall, type Refusal } from './commit.js';
import { authorizationDigest } from './digests.js';
import { voidHold } from './recovery.js';

/** A hold that a call may join. */
export interface Hold {
  readonly holdId: string;
  /** The action that was held, which the call becomes when it is sent. */
  readonly actionId: string;
  readonly state: 'pending' | 'approved';
  readonly authorizationDigest: string;
  /** The rule that asked. */
  readonly ruleId: string;
  /** Milliseconds since the epoch. */
  readonly expiresAt: number;
}

/**
 * The hold that is for exactly this call, if there is one. The authorization
 * digest is computed again from the request in hand, so a hold for other
 * arguments is never found.
 *
 * A hold for the same request under another policy or tool definition is voided
 * here: whoever answered it, or will, was shown something else. A hold that
 * expired must have been ended before, in this same transaction.
 */
export function findHold(
  tx: LedgerTransaction,
  call: DecidedCall,
  now: number,
): Hold | undefined {
  const { current, definitionDigest, identity, tool } = call;
  const rows = tx.all(
    `SELECT h.hold_id, h.action_id, h.state, h.authorization_digest,
            h.rule_id, h.expires_at, a.mode, a.policy_digest, a.definition_digest
       FROM holds h JOIN actions a ON a.action_id = h.action_id
      WHERE h.state IN ('pending', 'approved')
        AND a.upstream = ? AND a.tool = ? AND a.iss = ? AND a.sub = ?
      ORDER BY h.opened_at, h.hold_id`,
    current.policy.upstream,
    tool,
    identity.iss,
    identity.sub,
  );
  let found: Hold | undefined;
  for (const row of rows) {
    const actionId = row['action_id'] as string;
    const digest = row['authorization_digest'] as string;
    const expiresAt = row['expires_at'] as number;
    const underItsOwnTerms = authorizationDigest(tx.actionKey(actionId), {
      ...onCall(call, actionId),
      arguments: call.arguments,
      definitionDigest: row['definition_digest'] as string,
      policyDigest: row['policy_digest'] as string,
      expiresAt: new Date(expiresAt).toISOString(),
    });
    if (!hexEqual(digest, underItsOwnTerms)) continue;

    if (row['policy_digest'] !== current.digest) {
      voidHold(tx, row, 'policy-changed', now);
    } else if (row['definition_digest'] !== definitionDigest) {
      voidHold(tx, row, 'definition-changed', now);
    } else {
      found = {
        holdId: row['hold_id'] as string,
        actionId,
        state: row['state'] as Hold['state'],
        authorizationDigest: digest,
        ruleId: row['rule_id'] as string,
        expiresAt,
      };
    }
  }
  return found;
}

/** Opens a hold for a call, or says why nobody can be asked about it. */
export function openHold(
  tx: LedgerTransaction,
  call: DecidedCall,
  actionId: string,
  { writer, now }: { readonly writer: string; readonly now: number },
): Hold | Refusal {
  const { current, definitionDigest, effect, identity, ruling, tool } = call;
  const { policy, digest: policyDigest } = current;
  const rule = entryOf(policy.tools, tool);

  const { pending } = tx.get(
    `SELECT count(*) AS pending
       FROM holds h JOIN actions a ON a.action_id = h.action_id
      WHERE h.state = 'pending' AND a.iss = ? AND a.sub = ?`,
    identity.iss,
    identity.sub,
  )!;
  if ((pending as number) >= pendingCapOf(policy) && rule?.recovery !== true) {
    return builtin('too-many-pending');
  }

  const holdId = randomHoldId();
  const expires = now + parseDuration(defaultsOf(policy).approvalTtl)!;
  const reason = call.reasons.join('; ');
  const fields = onCall(call, actionId);
  const summary = renderSummary({
    ...fields,
    holdId,
    openedAt: now,
    expiresAt: expires,
    ruleId: ruling.ruleId,
    reason,
    // A call with other arguments than an object was refused before.
    arguments: call.arguments as Readonly<Record<string, unknown>>,
    identityFields: rule?.identityFields ?? [],
    quantityFields: (rule?.limits ?? []).flatMap((id) => {
      const quantity = entryOf(policy.limits, id)?.quantity;
      return quantity && 'arg' in quantity ? [quantity.arg] : [];
    }),
    description: call.description,
  });
  if ('unshowable' in summary) return builtin('unshowable');

  const expiresAt = new Date(expires).toISOString();
  const digest = authorizationDigest(tx.actionKey(actionId), {
    ...fields,
    arguments: call.arguments,
    definitionDigest,
    policyDigest,
    expiresAt,
  });
  tx.append({
    kind: 'hold',
    ...fields,
    holdId,
    effect,
    authorizationDigest: digest,
    ruleId: ruling.ruleId,
    reason,
    policyDigest,
    definitionDigest,
    expiresAt,
    argumentsCommitment: tx.putPayload(actionId, 'arguments', call.arguments),
    summaryCommitment: tx.putPayload(actionId, 'summary', summary.text),
    rendererVersion: RENDERER_VERSION,
  });
  tx.run(
    `INSERT INTO actions (action_id, state, mode, effect, upstream, tool, iss,
       sub, intent_key, policy_digest, definition_digest, writer, created_at)
     VALUES (?, 'held', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    actionId,
    policy.mode,
    effect,
    policy.upstream,
    tool,
    identity.iss,
    identity.sub,
    call.intentKey,
    policyDigest,
    definitionDigest,
    writer,
    now,
  );
  tx.run(
    `INSERT INTO holds (hold_id, action_id, state, authorization_digest,
       rule_id, reason, opened_at, expires_at)
     VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)`,
    holdId,
    actionId,
    digest,
    ruling.ruleId,
    reason,
    now,
    expires,
  );
  return {
    holdId,
    actionId,
    state: 'pending',
    authorizationDigest: digest,
    ruleId: ruling.ruleId,
    expiresAt: expires,
  };
}
