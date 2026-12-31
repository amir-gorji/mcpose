import { describe, expect, it } from 'vitest';
import * as digest from '../digest.js';
import { hexEqual, hmacHex, sha256Hex, subkeyLabel } from '../digest.js';

describe('labels', () => {
  it('are pinned', () => {
    const labels = Object.fromEntries(
      Object.entries(digest).filter(([name]) => name.startsWith('LABEL_')),
    );
    expect(
      { ...labels, subkey: subkeyLabel('example') },
      'A label is part of the trail format. Changing one is a new format: add new labels under a new prefix instead of editing these.',
    ).toEqual({
      LABEL_H: 'mcpose-hold/t1/h',
      LABEL_M: 'mcpose-hold/t1/m',
      LABEL_SEAL: 'mcpose-hold/t1/seal',
      LABEL_PAYLOAD: 'mcpose-hold/t1/payload',
      LABEL_AUTHZ: 'mcpose-hold/t1/authz',
      LABEL_INTENT: 'mcpose-hold/t1/intent',
      LABEL_LIMIT: 'mcpose-hold/t1/limit',
      LABEL_KEYID: 'mcpose-hold/t1/keyid',
      subkey: 'mcpose-hold/t1/key/example',
    });
  });
});

describe('digests', () => {
  it('match published test vectors', () => {
    // FIPS 180-2, "abc".
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    // RFC 4231, test case 2.
    expect(hmacHex(Buffer.from('Jefe'), 'what do ya want for nothing?')).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
  });
});

describe('hexEqual', () => {
  const hex = sha256Hex('x');

  it('accepts the same lowercase hex', () => {
    expect(hexEqual(hex, hex)).toBe(true);
  });

  it.each([
    ['uppercase hex', hex.toUpperCase()],
    ['odd length', `${hex}0`],
    ['a trailing non-hex character', `${hex}z`],
    ['a trailing newline', `${hex}\n`],
    ['an empty string', ''],
    ['another digest', sha256Hex('y')],
    ['a prefix', hex.slice(0, 32)],
  ])('rejects %s', (_name, stored) => {
    expect(hexEqual(stored, hex)).toBe(false);
  });

  it('rejects a malformed value even when both sides are the same', () => {
    for (const value of ['', 'AB', 'abc', 'zz']) {
      expect(hexEqual(value, value)).toBe(false);
    }
  });
});
