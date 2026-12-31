import { describe, it, expect } from 'vitest';
import { createProxyContext, createProxyServer } from 'mcpose';
import type { BackendClient, ProxyOptions } from 'mcpose';
import { createAuditMiddleware } from '../middleware.js';
import { createDefaultSigningKeyProvider } from '../signingKey.js';
import { createSensitivityResolver } from '../sensitivity.js';
import { verifyAuditChain } from '../verify.js';
import type { AuditEvent, AuditOptions } from '../types.js';

/**
 * The signed trail records what this proxy decided. An upstream that answers
 * with a governance reason has failed the call, not refused it (#321).
 */

const signingKey = createDefaultSigningKeyProvider('test-secret');
const MESSAGE = 'refused upstream';

/** An error as the SDK client raises it from a JSON-RPC error response. */
const upstreamRefusal = (): Error =>
  Object.assign(new Error(MESSAGE), {
    code: -32600,
    data: JSON.parse('{"rejectionReason":"POLICY_DENIED"}') as unknown,
  });

function makeProxy(
  audit: Partial<AuditOptions> = {},
  options: (
    toolMiddleware: NonNullable<ProxyOptions['toolMiddleware']>[number],
  ) => Partial<ProxyOptions> = () => ({}),
) {
  const events: AuditEvent[] = [];
  const { middleware, promptMiddleware } = createAuditMiddleware({
    signingKey,
    sensitivityResolver: createSensitivityResolver({ t: 'low' }),
    onEvent: (event) => void events.push(event),
    ...audit,
  });
  const fail = async (): Promise<never> => {
    throw upstreamRefusal();
  };
  const server = createProxyServer(
    {
      getServerCapabilities: () => ({ tools: {}, prompts: {} }),
      callTool: fail,
      getPrompt: fail,
    } as unknown as BackendClient,
    {
      name: 'provenance-test',
      toolMiddleware: [middleware],
      promptMiddleware: [promptMiddleware],
      ...options(middleware),
    },
  );
  const { _requestHandlers: handlers } = server as unknown as {
    _requestHandlers: Map<
      string,
      (req: object, extra: object) => Promise<unknown>
    >;
  };
  const invoke = (method: string): Promise<unknown> =>
    handlers.get(method)!({ method, params: { name: 't' } }, {});
  return { events, invoke };
}

describe('rejection provenance in the audit trail', () => {
  it.each(['tools/call', 'prompts/get'])(
    'records an upstream refusal of %s as an error that keeps its message',
    async (method) => {
      const { events, invoke } = makeProxy();
      await expect(invoke(method)).rejects.toMatchObject({
        data: { rejectionReason: 'POLICY_DENIED' },
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        outcome: 'error',
        error: { name: 'Error', message: MESSAGE },
      });
      expect(Object.hasOwn(events[0]!, 'rejectionReason')).toBe(false);
      expect(await verifyAuditChain(events, signingKey)).toEqual({
        valid: true,
      });
    },
  );

  it('does not let an upstream drop its call from the trail', async () => {
    const { events, invoke } = makeProxy({ includeRejections: false });
    await expect(invoke('tools/call')).rejects.toThrow(MESSAGE);
    expect(events).toHaveLength(1);
    expect(events[0]?.outcome).toBe('error');
  });

  it('keeps the origin when a middleware rebuilds the error', async () => {
    const { events, invoke } = makeProxy({}, (audit) => ({
      toolMiddleware: [
        async (req, next) => {
          try {
            return await next(req);
          } catch (err) {
            const { data } = err as { data: object };
            throw Object.assign(new Error('mapped'), { data: { ...data } });
          }
        },
        audit,
      ],
    }));
    await expect(invoke('tools/call')).rejects.toThrow('mapped');
    expect(events[0]).toMatchObject({
      outcome: 'error',
      error: { message: 'mapped' },
    });
  });

  it('still records an unmarked refusal, as middleware is documented to raise it', async () => {
    const { events, invoke } = makeProxy({}, (audit) => ({
      toolMiddleware: [
        async () => {
          throw upstreamRefusal();
        },
        audit,
      ],
    }));
    await expect(invoke('tools/call')).rejects.toThrow(MESSAGE);
    expect(events[0]).toMatchObject({
      outcome: 'rejected',
      rejectionReason: 'POLICY_DENIED',
    });
  });

  // Written with the key and not an import: the mark is a contract between
  // two packages that may come from separate installs.
  it.each([
    ['the error', (mark: object) => Object.assign(upstreamRefusal(), mark)],
    [
      'its data',
      (mark: object) =>
        Object.assign(new Error(MESSAGE), {
          data: { rejectionReason: 'POLICY_DENIED', ...mark },
        }),
    ],
  ])('reads a mark on %s alone', async (_n, make) => {
    const events: AuditEvent[] = [];
    const { middleware } = createAuditMiddleware({
      signingKey,
      sensitivityResolver: createSensitivityResolver({}),
      onEvent: (event) => void events.push(event),
    });
    const outcomeOf = async (value: unknown): Promise<string | undefined> => {
      await expect(
        middleware(
          { method: 'tools/call', params: { name: 't' } },
          async () => {
            throw make({ [Symbol.for('mcpose.upstreamError')]: value });
          },
          createProxyContext({ proxy: { name: 'p', version: '1' } }),
        ),
      ).rejects.toThrow(MESSAGE);
      return events.at(-1)?.outcome;
    };
    expect(await outcomeOf(true)).toBe('error');
    expect(await outcomeOf(undefined)).toBe('rejected');
  });
});
