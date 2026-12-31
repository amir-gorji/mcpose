import { randomBytes } from 'node:crypto';
import { hexEqual, sha256Hex } from '../digest.js';
import { entryOf, type Policy } from '../policy/schema.js';

/** 32 random bytes in base64url. It is a secret, and only its hash is kept. */
export const newToken = (): string => randomBytes(32).toString('base64url');

/**
 * Whether a text has the form of a token from `newToken`. Nothing else is ever
 * accepted, so a hash of a short word in the policy opens nothing.
 */
export const isToken = (text: string): boolean => /^[\w-]{43}$/.test(text);

/**
 * The approver whose token this is. Every approver is compared, each in
 * constant time, so the time says nothing about who is listed.
 */
export function approverOf(policy: Policy, token: string): string | undefined {
  if (!isToken(token)) return undefined;
  const digest = sha256Hex(token);
  let found: string | undefined;
  for (const id of Object.keys(policy.approvers ?? {})) {
    const entry = entryOf(policy.approvers, id);
    if (entry && hexEqual(entry.tokenSha256, digest)) found = id;
  }
  return found;
}
