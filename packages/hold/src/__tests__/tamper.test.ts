import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MUTATIONS,
  TAMPER_CASES,
  Target,
  undetectedMutations,
  verdictOn,
} from '../../evidence/tamper/matrix.js';
import { Reference } from '../../evidence/tamper/reference.js';
import { createKeys, loadKeys } from '../keys.js';
import { createLedger } from '../ledger/store.js';
import { main } from '../main.js';

let target: Target;
beforeAll(async () => {
  const from = { main, createKeys, loadKeys, createLedger };
  target = new Target(await Reference.write(from));
}, 60_000);
afterAll(() => target.reference.remove());

it('the reference trail has a few hundred records, of every kind', () => {
  expect(target.records.length).toBeGreaterThan(300);
  const kinds = new Set(target.records.map(({ body }) => body['kind']));
  expect([...kinds].sort()).toEqual([
    'approval',
    'carried',
    'conflict',
    'genesis',
    'hold',
    'intent',
    'late-answer',
    'outcome',
    'policy',
    'read',
    'refusal',
    'resolution',
    'start',
    'void',
  ]);
});

describe.each(['detected', 'not covered', 'twin'] as const)('%s', (is) => {
  it.each(TAMPER_CASES.filter((test) => test.is === is))(
    '$name',
    async (test) => {
      const verdict = await verdictOn(test, target);
      expect(verdict).toEqual(test.says(target));
      expect(verdict.exitCode).toBe(is === 'detected' ? 1 : 0);
    },
  );
});

it(
  'any single changed byte up to the checkpoint is found at its record',
  { timeout: 180_000, tags: ['exhaustive'] },
  async () => {
    expect(MUTATIONS).toBeGreaterThanOrEqual(500);
    expect(await undetectedMutations(target)).toEqual([]);
  },
);
