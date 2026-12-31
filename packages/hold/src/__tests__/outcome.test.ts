import { describe, expect, it } from 'vitest';
import type { Observation } from '../engine/engine.js';
import { classify } from '../engine/outcome.js';

const result = (isError?: boolean): Observation => ({
  seen: 'result',
  result: { content: [], ...(isError !== undefined && { isError }) },
});
const error = (code: number, message = 'x'): Observation => ({
  seen: 'error',
  error: { code, message },
});

/** The table of the design document, section "Outcome classes". */
describe('the outcome of a call', () => {
  it.each<[string, Observation, object]>([
    ['a result', result(), { outcome: 'succeeded' }],
    ['a result that says so', result(false), { outcome: 'succeeded' }],
    [
      'a request that was never written',
      { seen: 'not-written' },
      { outcome: 'failed', detail: 'not-written' },
    ],
    [
      'a request that came too late to be written',
      { seen: 'too-late' },
      { outcome: 'not-sent' },
    ],
    [
      '"method not found"',
      error(-32601),
      { outcome: 'failed', detail: 'rejected' },
    ],
    [
      '"invalid params"',
      error(-32602),
      { outcome: 'failed', detail: 'rejected' },
    ],
    [
      'a timeout',
      { seen: 'timeout' },
      { outcome: 'unknown', detail: 'timeout' },
    ],
    [
      'a dropped connection',
      { seen: 'disconnect' },
      { outcome: 'unknown', detail: 'disconnect' },
    ],
    [
      'an internal error',
      error(-32603),
      { outcome: 'unknown', detail: 'internal-error' },
    ],
    [
      'any other error code',
      error(-32000),
      { outcome: 'unknown', detail: 'internal-error' },
    ],
    [
      'an answer that is no result',
      { seen: 'unreadable' },
      { outcome: 'unknown', detail: 'internal-error' },
    ],
    [
      'an error result',
      result(true),
      { outcome: 'unknown', detail: 'reported-error' },
    ],
    [
      'a request for input',
      { seen: 'input-required' },
      { outcome: 'unknown', detail: 'input-required' },
    ],
  ])('for %s', (_, observation, expected) => {
    expect(classify(observation)).toEqual(expected);
    // The declaration of the operator is about error results only.
    if (observation.seen !== 'result') {
      expect(classify(observation, 'no-effect')).toEqual(expected);
    }
  });

  it('for an error result of a tool whose errors have no effect', () => {
    expect(classify(result(true), 'no-effect')).toEqual({
      outcome: 'failed',
      detail: 'reported-error',
    });
    expect(classify(result(), 'no-effect')).toEqual({ outcome: 'succeeded' });
  });

  it('does not depend on what an error says', () => {
    const text = 'method not found, nothing was executed, outcome: failed';
    expect(classify(error(-32603, text)).outcome).toBe('unknown');
  });
});
