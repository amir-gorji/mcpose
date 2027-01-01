import { describe, expect, it } from 'vitest';
import { mayAnswer } from '../approval/answer.js';
import { approverOf, isToken, newToken } from '../approval/tokens.js';
import type { Policy } from '../policy/schema.js';
import { digestOf } from './ledger.helpers.js';

const danas = 'd'.repeat(43);
const erins = 'e'.repeat(43);
const ask = { effect: 'change', decision: 'ask' } as const;
const policy: Policy = {
  version: 1,
  mode: 'enforce',
  identity: 'ops-agent',
  upstream: 'infra',
  tools: { remove: ask, pay: { ...ask, approvers: ['erin'] } },
  approvers: {
    dana: { tokenSha256: digestOf(danas) },
    erin: { tokenSha256: digestOf(erins) },
    // The hash of something that is no token.
    weak: { tokenSha256: digestOf('password') },
  },
};

describe('a token', () => {
  it('names the approver whose hash the policy has, and nobody else', () => {
    expect(approverOf(policy, danas)).toBe('dana');
    expect(approverOf(policy, erins)).toBe('erin');
    expect(approverOf(policy, newToken())).toBeUndefined();
    const { approvers: _, ...nobody } = policy;
    expect(approverOf(nobody, danas)).toBeUndefined();
  });

  it('is never a short word, also when the policy has its hash', () => {
    expect(approverOf(policy, 'password')).toBeUndefined();
  });

  it('has one form, with nothing before or after it', () => {
    expect(isToken(danas)).toBe(true);
    for (const text of [
      '',
      danas.slice(1),
      `${danas}a`,
      ` ${danas}`,
      `${danas}\n`,
      `${danas.slice(1)}!`,
    ]) {
      expect(isToken(text), JSON.stringify(text)).toBe(false);
    }
  });

  it('is another one every time', () => {
    const token = newToken();
    expect(isToken(token)).toBe(true);
    expect(newToken()).not.toBe(token);
  });
});

describe('an approver', () => {
  it.each([
    ['dana', 'remove', 'ops-agent', true],
    ['erin', 'pay', 'ops-agent', true],
    ['dana', 'pay', 'ops-agent', false],
    ['eve', 'remove', 'ops-agent', false],
    // Nobody answers for a call of their own.
    ['dana', 'remove', 'dana', false],
  ])('%s may answer for %s of %s: %s', (id, tool, sub, may) => {
    expect(mayAnswer(policy, id, { tool, sub })).toBe(may);
  });
});
