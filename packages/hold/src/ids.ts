import { randomBytes } from 'node:crypto';

/** Without I, L, O and U, so that a person can read an id out loud. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A new id with 80 random bits, such as `a-7Q2M...` for an action. */
export function randomId(prefix: 'a' | 'w'): string {
  const digits = Array.from(randomBytes(16), (byte) => ALPHABET[byte & 31]);
  return `${prefix}-${digits.join('')}`;
}
