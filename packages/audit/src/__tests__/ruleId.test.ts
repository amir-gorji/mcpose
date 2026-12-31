import { describe, it, expect } from 'vitest';
import type { PolicyDecision, ProxyContext } from 'mcpose';
import { chainPreimageFields } from '../chain.js';
import { createAuditMiddleware } from '../middleware.js';
import { createDefaultSigningKeyProvider } from '../signingKey.js';
import { verifyAuditChain } from '../verify.js';
import type { AuditEvent } from '../types.js';

/** The rule that decided is recorded, and covered by the chain (#340). */

const signingKey = createDefaultSigningKeyProvider('test-secret');

/** Records one call per decision, each stamped by the inner pipeline. */
async function record(
  ...decisions: (PolicyDecision | undefined)[]
): Promise<AuditEvent[]> {
  const events: AuditEvent[] = [];
  const { middleware } = createAuditMiddleware({
    signingKey,
    sensitivityResolver: () => 'low',
    onEvent: (event) => void events.push(event),
  });
  for (const [i, decision] of decisions.entries()) {
    const ctx: ProxyContext = {
      requestId: `request-${i}`,
      transport: 'http',
      sessionId: 'session-1',
      proxy: { name: 'p', version: '1' },
    };
    await middleware(
      { method: 'tools/call', params: { name: 't', arguments: {} } },
      async () => {
        if (decision !== undefined) ctx.policy = decision;
        if (decision?.decision === 'deny') {
          throw Object.assign(new Error('refused'), {
            data: { rejectionReason: 'POLICY_DENIED' },
          });
        }
        return { content: [] };
      },
      ctx,
    ).catch(() => undefined);
  }
  expect(events).toHaveLength(decisions.length);
  expect(await verifyAuditChain(events, signingKey)).toEqual({ valid: true });
  return events;
}

describe('ruleId on audit events', () => {
  it('names the rule that refused or allowed the call', async () => {
    const events = await record(
      { decision: 'deny', ruleId: 'no-wires', reason: 'POLICY_DENIED' },
      { decision: 'allow', ruleId: 'reader' },
    );
    expect(events).toMatchObject([
      { outcome: 'rejected', ruleId: 'no-wires' },
      { outcome: 'success', ruleId: 'reader' },
    ]);
  });

  it.each([
    ['changed', (e: AuditEvent) => ({ ...e, ruleId: 'other' })],
    [
      'removed',
      ({ ruleId: _dropped, ...rest }: AuditEvent) => rest as AuditEvent,
    ],
  ])('breaks the chain at its index when %s', async (_n, tamper) => {
    const events = await record(
      { decision: 'allow', ruleId: 'reader' },
      { decision: 'deny', ruleId: 'no-wires' },
    );
    events[1] = tamper(events[1]!);
    expect(await verifyAuditChain(events, signingKey)).toEqual({
      valid: false,
      index: 1,
      reason: 'chainHash mismatch',
    });
  });

  it('breaks the chain when added to an event that had none', async () => {
    const [event] = await record(undefined);
    expect(
      await verifyAuditChain([{ ...event!, ruleId: 'added' }], signingKey),
    ).toMatchObject({ valid: false, index: 0 });
  });

  it.each<[string, PolicyDecision | undefined]>([
    ['no decision', undefined],
    ['a decision that names no rule', { decision: 'deny' }],
    ['an empty id', { decision: 'allow', ruleId: '' }],
    [
      'an id that is not a string',
      { decision: 'allow', ruleId: 7 as unknown as string },
    ],
  ])('has no key at all for %s', async (_n, decision) => {
    const [event] = await record(decision);
    expect(event).not.toHaveProperty('ruleId');
    expect(chainPreimageFields(event!)).not.toHaveProperty('ruleId');
  });
});
