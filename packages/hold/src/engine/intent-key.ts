import { canonicalJson } from '../canonical.js';
import { hmacHex, LABEL_INTENT } from '../digest.js';
import { resolvePointer } from '../pointer.js';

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
    readonly identity: { readonly iss: string; readonly sub: string };
    readonly arguments: Readonly<Record<string, unknown>>;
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
