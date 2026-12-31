import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import type { ProxyContext } from 'mcpose';
import {
  createAuditMiddleware,
  createDefaultSigningKeyProvider,
  createInMemorySubjectKeyStore,
  verifyAuditChain,
  verifyEventPayloads,
} from '../index.js';
import type {
  AuditEvent,
  AuditOptions,
  HighAuditEvent,
  LowAuditEvent,
  SensitivityTier,
  SigningKeyProvider,
} from '../index.js';
import {
  recordedKeyStore,
  recordedSigningKey,
  recordings,
} from './fixtures/recorded.js';

const signingKey = createDefaultSigningKeyProvider('test-secret');
const MATCH = { status: 'match' };

/** One call per tier, then one that throws, in one session. */
async function record(
  options: Partial<AuditOptions> = {},
  tiers: SensitivityTier[] = ['low', 'medium', 'high'],
): Promise<AuditEvent[]> {
  const events: AuditEvent[] = [];
  const { middleware } = createAuditMiddleware({
    signingKey,
    sensitivityResolver: (tool) => tool as SensitivityTier,
    onEvent: (event) => void events.push(event),
    ...options,
  });
  for (const [i, tier] of [...tiers, tiers.at(-1)!].entries()) {
    const ctx: ProxyContext = {
      requestId: `request-${i}`,
      transport: 'http',
      sessionId: 'session-1',
      proxy: { name: 'p', version: '1' },
      identity: {
        sub: 'user-1',
        type: 'human',
        roles: [],
        claims: {},
        resolvedAt: '2026-01-01T00:00:00.000Z',
        source: 'jwt',
      },
    };
    await middleware(
      { method: 'tools/call', params: { name: tier, arguments: { n: i } } },
      async () => {
        if (i === tiers.length) throw new Error('upstream down');
        return { content: [{ type: 'text', text: `out-${i}` }] };
      },
      ctx,
    ).catch(() => undefined);
  }
  expect(events).toHaveLength(tiers.length + 1);
  // As a sink would hand them back.
  return JSON.parse(JSON.stringify(events)) as AuditEvent[];
}

const low = (event: AuditEvent | undefined): LowAuditEvent =>
  event as LowAuditEvent;
const high = (event: AuditEvent | undefined): HighAuditEvent =>
  event as HighAuditEvent;

describe('verifyEventPayloads', () => {
  it('matches every event of an untouched trail', async () => {
    expect(await verifyEventPayloads(await record(), { signingKey })).toEqual([
      MATCH,
      MATCH,
      MATCH,
      MATCH,
    ]);
  });

  it.each(recordings)(
    'matches the trail 3.1.0 recorded for session $sessionId',
    async ({ events }) => {
      expect(
        await verifyEventPayloads(events, {
          signingKey: recordedSigningKey,
          keyStore: recordedKeyStore,
        }),
      ).toEqual(events.map(() => MATCH));
    },
  );

  it('has nothing to say about an empty list', async () => {
    expect(await verifyEventPayloads([], { signingKey })).toEqual([]);
  });

  it.each([0, 1])(
    'finds a changed plaintext body that the chain does not (event %i)',
    async (index) => {
      const events = await record();
      const event = low(events[index]);

      events[index] = { ...event, inputRaw: { n: 99 } };
      expect(await verifyAuditChain(events, signingKey)).toEqual({
        valid: true,
      });
      const input = await verifyEventPayloads(events, { signingKey });
      expect(input[index]).toEqual({ status: 'mismatch', sides: ['input'] });
      expect(input.filter((r) => r.status === 'match')).toHaveLength(3);

      events[index] = { ...event, outputRaw: null };
      const output = await verifyEventPayloads(events, { signingKey });
      expect(output[index]).toEqual({ status: 'mismatch', sides: ['output'] });
    },
  );

  it('finds changed, swapped and missing ciphertexts', async () => {
    const events = await record();
    const event = high(events[2]);
    const other = high(events[3]);
    const check = async (change: Partial<HighAuditEvent>) =>
      (await verifyEventPayloads([{ ...event, ...change }], { signingKey }))[0];

    const bytes = Buffer.from(event.outputEncrypted, 'base64');
    bytes[bytes.length - 1]! ^= 1;
    expect(await check({ outputEncrypted: bytes.toString('base64') })).toEqual({
      status: 'mismatch',
      sides: ['output'],
    });
    expect(await check({ inputEncrypted: other.inputEncrypted })).toEqual({
      status: 'mismatch',
      sides: ['input'],
    });
    expect(await check({ inputEncrypted: '' })).toEqual({
      status: 'mismatch',
      sides: ['input'],
    });
    expect(
      await check({
        inputEncrypted: event.outputEncrypted,
        outputEncrypted: event.inputEncrypted,
      }),
    ).toEqual({ status: 'mismatch', sides: ['input', 'output'] });
  });

  it('compares a genuine ciphertext with the hash the chain covers', async () => {
    const events = await record();
    expect(
      await verifyEventPayloads(
        [{ ...high(events[2]), inputHash: events[3]!.inputHash }],
        { signingKey },
      ),
    ).toEqual([{ status: 'mismatch', sides: ['input'] }]);
  });

  it('reports a tier it does not know', async () => {
    const [event] = await record();
    expect(
      await verifyEventPayloads(
        [{ ...low(event), sensitivityTier: 'secret' as 'low' }],
        { signingKey },
      ),
    ).toEqual([
      { status: 'not-checkable', reason: 'the sensitivity tier is unknown' },
    ]);
  });

  it('checks plaintext events when the signing provider is down', async () => {
    const events = await record();
    const down: SigningKeyProvider = {
      ...signingKey,
      sign: async () => {
        throw new Error('leaked-key-material');
      },
    };
    const unavailable = {
      status: 'not-checkable',
      reason: 'the encryption key is not available',
    };
    expect(await verifyEventPayloads(events, { signingKey: down })).toEqual([
      MATCH,
      MATCH,
      unavailable,
      unavailable,
    ]);
  });
});

describe('verifyEventPayloads on erasable events', () => {
  const UNCONFIRMED = {
    status: 'not-checkable',
    reason:
      'neither payload matches under the current subject key: the key was destroyed or replaced, or both payloads were changed',
  };

  it('matches while the subject key exists', async () => {
    const keyStore = createInMemorySubjectKeyStore();
    const events = await record({ keyStore });
    expect(await verifyEventPayloads(events, { signingKey, keyStore })).toEqual(
      events.map(() => MATCH),
    );
  });

  it('is not checkable once the subject key was destroyed', async () => {
    const keyStore = createInMemorySubjectKeyStore();
    const events = await record({ keyStore });
    await keyStore.destroy('user-1');
    expect(await verifyEventPayloads(events, { signingKey, keyStore })).toEqual(
      events.map(() => UNCONFIRMED),
    );
    expect(await verifyAuditChain(events, signingKey)).toEqual({ valid: true });
  });

  it('finds one changed side, because the other confirms the key', async () => {
    const keyStore = createInMemorySubjectKeyStore();
    const events = await record({ keyStore });
    const results = await verifyEventPayloads(
      [
        { ...low(events[0]), inputRaw: { n: 99 } },
        { ...high(events[2]), outputEncrypted: 'AAAA' },
      ],
      { signingKey, keyStore },
    );
    expect(results).toEqual([
      { status: 'mismatch', sides: ['input'] },
      { status: 'mismatch', sides: ['output'] },
    ]);
  });

  it('is not checkable without a store, or when the store has no key', async () => {
    const events = await record({ keyStore: createInMemorySubjectKeyStore() });
    expect((await verifyEventPayloads(events, { signingKey }))[0]).toEqual({
      status: 'not-checkable',
      reason: 'no subject key store was given for an erasable event',
    });
    const secret = createHash('sha256').update('subject').digest('hex');
    for (const getOrCreate of [
      async () => {
        throw new Error(secret);
      },
      async () => undefined as unknown as Buffer,
      // Node quotes a value of the wrong type in its own error message.
      async () => ({ secret }) as unknown as Buffer,
    ]) {
      expect(
        (
          await verifyEventPayloads(events, {
            signingKey,
            keyStore: { getOrCreate },
          })
        )[0],
      ).toEqual({
        status: 'not-checkable',
        reason: 'the subject key is not available',
      });
    }
  });
});

it('verifyEventPayloads never exposes key material', async () => {
  const seen: Buffer[] = [];
  const keep = async (key: Promise<Buffer>): Promise<Buffer> => {
    seen.push(await key);
    return key;
  };
  const store = createInMemorySubjectKeyStore();
  const options = {
    signingKey: {
      ...signingKey,
      sign: (data: Buffer) => keep(signingKey.sign(data)),
    },
    keyStore: { getOrCreate: (sub: string) => keep(store.getOrCreate(sub)) },
  };
  const events = [
    ...(await record()),
    ...(await record({ keyStore: store })),
    { ...high((await record())[2]), inputEncrypted: 'AAAA' },
  ];
  const untouched = JSON.stringify(await verifyEventPayloads(events, options));
  await store.destroy('user-1');
  const erased = JSON.stringify(await verifyEventPayloads(events, options));

  expect(seen.length).toBeGreaterThan(2);
  for (const key of seen) {
    for (const encoding of ['hex', 'base64', 'base64url', 'latin1'] as const) {
      expect(untouched + erased).not.toContain(key.toString(encoding));
    }
    expect(untouched + erased).not.toContain(JSON.stringify(key));
  }
});
