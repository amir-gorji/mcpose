import { describe, it, expect } from 'vitest';
import type { ProxyContext } from 'mcpose';
import { createAuditMiddleware } from '../middleware.js';
import { createDefaultSigningKeyProvider } from '../signingKey.js';
import { verifyAuditChain } from '../verify.js';
import type { AuditEvent, AuditOptions, SensitivityTier } from '../types.js';
import { decryptPayload } from './fixtures/decrypt.js';

/**
 * `error` is never encrypted, and an upstream error often quotes the data it
 * failed on, so a high-tier event keeps what was thrown in its encrypted
 * output instead (#337).
 */

const signingKey = createDefaultSigningKeyProvider('test-secret');
const MARKER = 'marker-4000';
const WITHHELD =
  'The error text is withheld from the plaintext record of a high-tier event';

async function record(
  thrown: unknown,
  resolver: AuditOptions['sensitivityResolver'] = () => 'high',
): Promise<AuditEvent> {
  const events: AuditEvent[] = [];
  const { middleware } = createAuditMiddleware({
    signingKey,
    sensitivityResolver: resolver,
    onEvent: (event) => void events.push(event),
    onAuditError: () => undefined,
  });
  const ctx: ProxyContext = {
    requestId: 'request-1',
    transport: 'http',
    sessionId: 'session-1',
    proxy: { name: 'p', version: '1' },
  };
  await expect(
    middleware(
      { method: 'tools/call', params: { name: 't', arguments: {} } },
      async () => {
        throw thrown;
      },
      ctx,
    ),
  ).rejects.toBe(thrown);
  expect(events).toHaveLength(1);
  expect(await verifyAuditChain(events, signingKey)).toEqual({ valid: true });
  return events[0]!;
}

const named = (name: unknown, message = MARKER): Error =>
  Object.assign(new Error(message), { name });

describe('a high-tier call that threw', () => {
  it.each<[string, AuditOptions['sensitivityResolver']]>([
    ['resolves to high', () => 'high'],
    ['has an unknown tier', () => 'secret' as SensitivityTier],
    [
      'has a resolver that fails',
      () => {
        throw new Error('resolver down');
      },
    ],
  ])('keeps the text only in the ciphertext when it %s', async (_n, tier) => {
    const event = await record(named('TypeError', `row ${MARKER}`), tier);
    expect(event).toMatchObject({
      sensitivityTier: 'high',
      outcome: 'error',
      error: { name: 'TypeError', message: WITHHELD },
    });
    expect(JSON.stringify(event)).not.toContain(MARKER);
    expect(await decryptPayload(event, 'output', signingKey)).toEqual({
      thrownError: { name: 'TypeError', message: `row ${MARKER}` },
    });
  });

  it.each([
    ['A_1'.padEnd(64, 'x'), true],
    ['A'.repeat(65), false],
    ['', false],
    [`Failed for ${MARKER}`, false],
    ['Error\n', false],
    ['Error-1', false],
    [42, false],
  ])('handles the name %j', async (name, kept) => {
    const event = await record(named(name));
    expect(event.error?.name).toBe(kept ? name : 'Error');
    expect(await decryptPayload(event, 'output', signingKey)).toEqual({
      thrownError: { name, message: MARKER },
    });
  });

  it('withholds a thrown value that is not an Error', async () => {
    const event = await record(MARKER);
    expect(event.error).toEqual({ name: 'Error', message: WITHHELD });
    expect(await decryptPayload(event, 'output', signingKey)).toEqual({
      thrownError: { name: 'Error', message: MARKER },
    });
  });

  it('commits to the thrown text through outputHash', async () => {
    const [a, b] = [
      await record(named('E', 'a')),
      await record(named('E', 'b')),
    ];
    expect(a.outputHash).not.toBe(b.outputHash);
  });

  it('leaves a refusal as it was, with no error text anywhere', async () => {
    const event = await record(
      Object.assign(new Error(MARKER), {
        data: { rejectionReason: 'POLICY_DENIED' },
      }),
    );
    expect(event.outcome).toBe('rejected');
    expect(event).not.toHaveProperty('error');
    expect(JSON.stringify(event)).not.toContain(MARKER);
    expect(await decryptPayload(event, 'output', signingKey)).toBeNull();
  });
});

it.each<SensitivityTier>(['low', 'medium'])(
  'a %s-tier call that threw keeps the text in plaintext',
  async (tier) => {
    const event = await record(named('Odd name', MARKER), () => tier);
    expect(event.error).toEqual({ name: 'Odd name', message: MARKER });
    expect(event).toHaveProperty('outputRaw', undefined);
  },
);
