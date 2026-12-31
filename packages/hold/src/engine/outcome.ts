import type { Observation } from './engine.js';

/** What the trail says about a call that has an intent. */
export interface Outcome {
  readonly outcome: 'succeeded' | 'failed' | 'not-sent' | 'unknown';
  /** A code of ADR-0026. Every `failed` and every `unknown` has one. */
  readonly detail?: string;
}

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

/**
 * `failed` means that the call provably did not run, because it frees a limit
 * and allows a repeat. An error is no such proof: a tool can act and then
 * report one. So only the code of an answer is looked at and never its text,
 * and whatever is not covered here is `unknown`.
 */
export function classify(
  observation: Observation,
  onReportedError: 'unknown' | 'no-effect' = 'unknown',
): Outcome {
  switch (observation.seen) {
    case 'result':
      if (observation.result.isError !== true) return { outcome: 'succeeded' };
      return {
        outcome: onReportedError === 'no-effect' ? 'failed' : 'unknown',
        detail: 'reported-error',
      };
    case 'error': {
      const { code } = observation.error;
      return code === METHOD_NOT_FOUND || code === INVALID_PARAMS
        ? { outcome: 'failed', detail: 'rejected' }
        : { outcome: 'unknown', detail: 'internal-error' };
    }
    case 'not-written':
      return { outcome: 'failed', detail: 'not-written' };
    case 'too-late':
      return { outcome: 'not-sent' };
    case 'timeout':
    case 'disconnect':
    case 'input-required':
      return { outcome: 'unknown', detail: observation.seen };
    case 'cancelled':
    case 'unreadable':
      return { outcome: 'unknown', detail: 'internal-error' };
  }
}
