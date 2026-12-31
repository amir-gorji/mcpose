import { canonicalJson } from '../canonical.js';
import { hmacHex, LABEL_AUTHZ, LABEL_INTENT } from '../digest.js';
import { resolvePointer } from '../pointer.js';

/** Who calls, as every digest and record names them: no claim ever enters. */
export interface CallIdentity {
  readonly iss: string;
  readonly sub: string;
}

/**
 * Recognises a repeat of a call, whatever the policy or the tool definition
 * are by then. It is kept in the state tables only and never in the trail.
 *
 * With declared identity fields only those count. A field that the arguments
 * do not have is left out, so it differs from one that is `null`.
 */
export function intentKey(
  subkey: Uint8Array,
  call: {
    readonly upstream: string;
    readonly tool: string;
    readonly identity: CallIdentity;
    readonly arguments: unknown;
    readonly identityFields: readonly string[] | undefined;
  },
): string {
  const { upstream, tool, identity, identityFields } = call;
  const fields =
    identityFields === undefined
      ? call.arguments
      : Object.fromEntries(
          identityFields.map((pointer) => [
            pointer,
            resolvePointer(call.arguments, pointer),
          ]),
        );
  return hmacHex(
    subkey,
    canonicalJson({
      d: LABEL_INTENT,
      v: 1,
      upstream,
      tool,
      identity: { iss: identity.iss, sub: identity.sub },
      fields,
    }),
  );
}

/** Reserved for an operator stop. It is part of the digest already. */
export const STOP_EPOCH = 0;

/**
 * Binds one action to the exact request, tool definition and policy that it
 * was decided on. It differs as soon as one of them does.
 *
 * The key is random and belongs to the action, so nobody can confirm a guess
 * at the arguments once that key is gone.
 */
export function authorizationDigest(
  actionKey: Uint8Array,
  call: {
    readonly actionId: string;
    readonly upstream: string;
    readonly tool: string;
    readonly identity: CallIdentity;
    readonly arguments: unknown;
    readonly definitionDigest: string;
    readonly policyDigest: string;
    /** As in the record of the hold. Left out for a call without one. */
    readonly expiresAt?: string | undefined;
  },
): string {
  const { identity } = call;
  return hmacHex(
    actionKey,
    canonicalJson({
      d: LABEL_AUTHZ,
      v: 1,
      actionId: call.actionId,
      upstream: call.upstream,
      tool: call.tool,
      identity: { iss: identity.iss, sub: identity.sub },
      arguments: call.arguments,
      definitionDigest: call.definitionDigest,
      policyDigest: call.policyDigest,
      stopEpoch: STOP_EPOCH,
      expiresAt: call.expiresAt,
    }),
  );
}
