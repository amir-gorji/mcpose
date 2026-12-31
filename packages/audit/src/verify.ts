import { timingSafeEqual } from 'node:crypto';
import type {
  AuditEvent,
  ReplayManifest,
  SigningKeyProvider,
  SubjectKeyStore,
} from './types.js';
import { chainPreimageFields, computeChainHash } from './chain.js';
import { manifestSigningPayload } from './middleware.js';
import {
  DOMAIN_ENC,
  decryptPayload,
  deriveEventKey,
  deriveHashSubkey,
  payloadHash,
  serializePayload,
} from './payload.js';
import type { PayloadSide } from './payload.js';

const DOMAIN_CHAIN = Buffer.from('mcpose/v2/chain');

export type ChainVerification =
  { valid: true } | { valid: false; index: number; reason: string };

/**
 * Canonical hex: lowercase, even length, hex digits only, non-empty. This
 * is what the producer writes (`digest('hex')`), and the exact string a
 * third-party verifier compares.
 */
const CANONICAL_HEX = /^(?:[0-9a-f]{2})+$/;

/**
 * Compares a stored hex string against the recomputed value in constant
 * time. The stored string must be canonical first: Node's hex decoder drops
 * a trailing odd nibble and stops at the first non-hex character, so
 * `sig + '0'`, `sig + 'z'` and `SIG` all decode to the stored bytes and would
 * otherwise verify. The verifiers authenticate the stored string itself, not
 * just its decoding, so two implementations agree on one artifact (#281).
 */
function hexEqual(storedHex: string, expectedHex: string): boolean {
  if (!CANONICAL_HEX.test(storedHex)) return false;
  const a = Buffer.from(storedHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * KEYED chain verification: recomputes every event's chainHash from its
 * preimage fields with the chain key derived through the signing oracle.
 * Unlike the keyless `assertAuditChainIntegrity` in @mcpose/testing, this
 * detects key-inconsistent forgeries — a rewritten event, a renumbered
 * suffix, or a chain built under a different secret.
 *
 * An empty event list is invalid: truncation-to-zero must not verify.
 */
export async function verifyAuditChain(
  events: readonly AuditEvent[],
  signingKey: SigningKeyProvider,
): Promise<ChainVerification> {
  if (events.length === 0) {
    return { valid: false, index: 0, reason: 'empty event list' };
  }

  const chainKey = await signingKey.sign(DOMAIN_CHAIN);
  let prevChainHash = '';

  for (const [i, event] of events.entries()) {
    if (event.replayManifestPosition !== i) {
      return {
        valid: false,
        index: i,
        reason: `replayManifestPosition ${event.replayManifestPosition}, expected ${i}`,
      };
    }
    const expected = computeChainHash(
      chainPreimageFields(event),
      prevChainHash,
      chainKey,
    );
    if (!hexEqual(event.chainHash, expected)) {
      return { valid: false, index: i, reason: 'chainHash mismatch' };
    }
    prevChainHash = event.chainHash;
  }

  return { valid: true };
}

/**
 * Recomputes the manifest's signature (which covers every manifest field,
 * not just the Merkle root) and compares it in constant time.
 */
export async function verifyManifestSignature(
  manifest: ReplayManifest,
  signingKey: SigningKeyProvider,
): Promise<boolean> {
  const { signature, ...unsigned } = manifest;
  const expected = await signingKey.sign(
    Buffer.from(manifestSigningPayload(unsigned)),
  );
  return hexEqual(signature, expected.toString('hex'));
}

/** What {@link verifyEventPayloads} found for one event. */
export type PayloadVerification =
  | { status: 'match' }
  | { status: 'mismatch'; sides: PayloadSide[] }
  | { status: 'not-checkable'; reason: string };

export interface VerifyEventPayloadsOptions {
  /** The provider the trail was recorded with. */
  signingKey: SigningKeyProvider;
  /**
   * Source of the subject keys, needed only for events marked `erasable`.
   *
   * `getOrCreate` is called with each event's `identity.sub`, and a full
   * `SubjectKeyStore` creates a fresh key there for a subject it has erased.
   * Pass a read-only lookup that rejects for an unknown subject to avoid that.
   */
  keyStore?: Pick<SubjectKeyStore, 'getOrCreate'>;
}

/**
 * Compares the stored payload bodies with the `inputHash` and `outputHash`
 * recorded beside them, and returns one result per event, in order.
 *
 * It does not check the hashes themselves: only {@link verifyAuditChain} proves
 * that those are the recorded ones, so a `match` means something only on a
 * chain that verifies. Never throws for an unavailable key, and a reason never
 * repeats a provider's own error text, which could carry key material.
 */
export async function verifyEventPayloads(
  events: readonly AuditEvent[],
  options: VerifyEventPayloadsOptions,
): Promise<PayloadVerification[]> {
  const { signingKey, keyStore } = options;
  let encRoot: Promise<Buffer | undefined> | undefined;

  const verifyOne = async (event: AuditEvent): Promise<PayloadVerification> => {
    let subjectKey: Buffer | undefined;
    if (event.erasable !== undefined) {
      if (keyStore === undefined) {
        return notCheckable(
          'no subject key store was given for an erasable event',
        );
      }
      subjectKey = await keyOrNothing(() =>
        keyStore.getOrCreate(event.identity.sub),
      );
      if (subjectKey === undefined) {
        return notCheckable('the subject key is not available');
      }
    }

    let bodies: Record<PayloadSide, string | Buffer | undefined>;
    switch (event.sensitivityTier) {
      case 'low':
      case 'medium':
        bodies = {
          input: serializePayload(event.inputRaw),
          output: serializePayload(event.outputRaw),
        };
        break;
      case 'high': {
        const root =
          subjectKey ??
          (await (encRoot ??= keyOrNothing(() => signingKey.sign(DOMAIN_ENC))));
        if (root === undefined) {
          return notCheckable('the encryption key is not available');
        }
        const { id, sessionId, replayManifestPosition: position } = event;
        const key = deriveEventKey(root, sessionId, position, id);
        bodies = {
          input: decryptPayload(event.inputEncrypted, key, id, 'input'),
          output: decryptPayload(event.outputEncrypted, key, id, 'output'),
        };
        break;
      }
      default:
        return notCheckable('the sensitivity tier is unknown');
    }

    const hashSubkey = deriveHashSubkey(subjectKey);
    const matches = (body: string | Buffer | undefined, hash: string) =>
      body !== undefined && hexEqual(hash, payloadHash(body, hashSubkey));
    const sides: PayloadSide[] = [];
    if (!matches(bodies.input, event.inputHash)) sides.push('input');
    if (!matches(bodies.output, event.outputHash)) sides.push('output');

    if (sides.length === 0) return { status: 'match' };
    // One matching side proves the key is the one the event was recorded
    // under. With none, a destroyed key and a changed event look the same.
    if (subjectKey !== undefined && sides.length === 2) {
      return notCheckable(
        'neither payload matches under the current subject key: the key was destroyed or replaced, or both payloads were changed',
      );
    }
    return { status: 'mismatch', sides };
  };

  const results: PayloadVerification[] = [];
  for (const event of events) results.push(await verifyOne(event));
  return results;
}

function notCheckable(reason: string): PayloadVerification {
  return { status: 'not-checkable', reason };
}

/** The key, or `undefined` when the provider fails or returns something else. */
async function keyOrNothing(
  fetch: () => Promise<Buffer>,
): Promise<Buffer | undefined> {
  try {
    const key: unknown = await fetch();
    return Buffer.isBuffer(key) ? key : undefined;
  } catch {
    return undefined;
  }
}
