import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'node:crypto';
import { sha256hex, stableStringify } from './chain.js';

// How a payload is hashed, keyed and encrypted. Shared by the producer
// (middleware) and the verifier (`verifyEventPayloads`) so the two cannot
// drift. The labels are part of format v2: see ADR-0003, ADR-0004 and ADR-0018.

/** Signed through the oracle to obtain the default mode's encryption root. */
export const DOMAIN_ENC = Buffer.from('mcpose/v2/enc');
const DOMAIN_EVENT_KEY = 'mcpose/v2/eventkey\0';
const DOMAIN_AAD = 'mcpose/v2/aad\0';
// Erasable mode only (ADR-0018): keys the payload hashes so that destroying a
// subject key destroys confirmability along with decryptability. A new label
// for a new mechanism is additive within v2 — no existing label changes, and
// no default-mode event is derived under it.
const DOMAIN_HASH_KEY = 'mcpose/v2/hashkey';

const IV_BYTES = 12;
const TAG_BYTES = 16;

export type PayloadSide = 'input' | 'output';

/**
 * Per-event AES key. Bound to session + position + event id so no two
 * events can share a key even if a host reuses a ProxyContext (and with it
 * a requestId) across calls.
 */
export function deriveEventKey(
  root: Buffer,
  sessionId: string | undefined,
  position: number,
  eventId: string,
): Buffer {
  return createHmac('sha256', root)
    .update(`${DOMAIN_EVENT_KEY}${sessionId ?? ''}\0${position}\0${eventId}`)
    .digest();
}

/**
 * Erasable mode: one subkey off the subject key keys both payload hashes.
 * Derived per event rather than held anywhere, so it dies with the subject key
 * it came from (ADR-0018). Default mode has none.
 */
export function deriveHashSubkey(
  subjectKey: Buffer | undefined,
): Buffer | undefined {
  return subjectKey === undefined
    ? undefined
    : createHmac('sha256', subjectKey).update(DOMAIN_HASH_KEY).digest();
}

/** The bytes a payload is hashed and encrypted as. Nothing reads as `null`. */
export function serializePayload(value: unknown): string {
  return stableStringify(value ?? null);
}

/**
 * Hash of one serialized payload.
 *
 * Default mode: plain `sha256`, unchanged and unkeyed, so a replay verifier
 * needs no key custody. Erasable mode: `HMAC-SHA256` under a subkey of the
 * subject key, so an adversary holding a candidate payload cannot confirm it
 * against an erased event's hash (ADR-0018). Both hash the same
 * `stableStringify` bytes, so only the key changes.
 */
export function payloadHash(
  serialized: string | Buffer,
  hashSubkey: Buffer | undefined,
): string {
  return hashSubkey === undefined
    ? sha256hex(serialized)
    : createHmac('sha256', hashSubkey).update(serialized).digest('hex');
}

/** Binds a ciphertext to its event and side, so the two cannot be swapped. */
function payloadAad(eventId: string, side: PayloadSide): Buffer {
  return Buffer.from(`${DOMAIN_AAD}${eventId}\0${side}`);
}

/** `base64(iv ‖ tag ‖ ciphertext)` under AES-256-GCM. */
export function encryptPayload(
  serialized: string,
  key: Buffer,
  eventId: string,
  side: PayloadSide,
): string {
  if (key.length !== 32) {
    throw new RangeError(
      `encryptPayload: expected a 32-byte key, got ${key.length}`,
    );
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(payloadAad(eventId, side));
  const encrypted = Buffer.concat([
    cipher.update(serialized, 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

/**
 * Reverses {@link encryptPayload}. `undefined` when the stored value is not a
 * ciphertext made under this key for this event and side.
 */
export function decryptPayload(
  stored: string,
  key: Buffer,
  eventId: string,
  side: PayloadSide,
): Buffer | undefined {
  try {
    const sealed = Buffer.from(stored, 'base64');
    const bodyStart = IV_BYTES + TAG_BYTES;
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      sealed.subarray(0, IV_BYTES),
      { authTagLength: TAG_BYTES },
    );
    decipher.setAuthTag(sealed.subarray(IV_BYTES, bodyStart));
    decipher.setAAD(payloadAad(eventId, side));
    return Buffer.concat([
      decipher.update(sealed.subarray(bodyStart)),
      decipher.final(),
    ]);
  } catch {
    return undefined;
  }
}
