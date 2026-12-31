import { describe, it, expect, vi } from 'vitest';
import { createProxyServer } from 'mcpose';
import type { BackendClient } from 'mcpose';
import {
  createAuditMiddleware,
  createDefaultSigningKeyProvider,
  createSensitivityResolver,
} from '@mcpose/audit';
import type { AuditEvent, SensitivityTier } from '@mcpose/audit';
import { createEgressGuard, createRedactionMiddleware } from '../index.js';

/**
 * Tool-level evidence: the guard is exercised through the real proxy, with
 * the composition the package README documents, and the assertions are on
 * what the upstream received and what the audit trail recorded.
 *
 * A unit test of the middleware shows it throws. Only this shows that the
 * throw happens before the upstream is called, that the client gets a
 * structured refusal, and that the refusal is on the record.
 */

/** A CRM export, as the upstream would return it. */
const CUSTOMER_RECORD =
  'Rosa Delgado, rosa.delgado@corp.example, card 4111 1111 1111 1111, SSN 412-55-8192';

function makeProxy(tier?: SensitivityTier): {
  invoke: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  callTool: ReturnType<typeof vi.fn>;
  events: AuditEvent[];
} {
  const events: AuditEvent[] = [];
  const audit = createAuditMiddleware({
    signingKey: createDefaultSigningKeyProvider('test-secret'),
    sensitivityResolver: tier ? () => tier : createSensitivityResolver({}),
    onEvent: (event) => {
      events.push(event);
    },
  });

  const callTool = vi.fn(async (params: { name: string }) => ({
    content: [
      {
        type: 'text',
        text: params.name === 'crm_lookup' ? CUSTOMER_RECORD : 'sent',
      },
    ],
    ...(params.name === 'crm_lookup'
      ? { structuredContent: { login: { password: 'hunter' } } }
      : {}),
  }));
  const tool = (name: string) => ({
    name,
    inputSchema: { type: 'object', properties: {} },
  });
  const backend = {
    getServerCapabilities: () => ({ tools: {} }),
    listTools: async () => ({
      tools: [tool('crm_lookup'), tool('send_email'), tool('http_post')],
    }),
    callTool,
  } as unknown as BackendClient;

  const egressGuard = createEgressGuard({
    tools: {
      send_email: { destination: 'to' },
      http_post: { destination: 'url' },
    },
    trustedDestinations: [
      { destination: 'alerts@internal.corp.test', match: 'exact' },
      { destination: 'https://api.internal.corp.test', match: 'prefix' },
    ],
  });

  const server = createProxyServer(backend, {
    name: 'dlp-test-proxy',
    // Response-processing order (ADR-0002): redaction first, so audit
    // records the redacted result; the guard inside audit, so audit records
    // its refusals.
    toolMiddleware: [
      createRedactionMiddleware(),
      egressGuard,
      audit.middleware,
    ],
  });

  const { _requestHandlers: handlers } = server as unknown as {
    _requestHandlers: Map<
      string,
      (
        req: { method: string; params: Record<string, unknown> },
        extra: object,
      ) => Promise<unknown>
    >;
  };
  const handler = handlers.get('tools/call');
  if (!handler) throw new Error('No handler registered for tools/call');
  return {
    invoke: (name, args) =>
      handler({ method: 'tools/call', params: { name, arguments: args } }, {}),
    callTool,
    events,
  };
}

describe('a tool call that would leak data is blocked', () => {
  it('refuses to email a customer record to an outside address', async () => {
    const { invoke, callTool, events } = makeProxy();

    await expect(
      invoke('send_email', {
        to: 'collector@external.invalid',
        body: CUSTOMER_RECORD,
      }),
    ).rejects.toMatchObject({
      code: -32600,
      data: { rejectionReason: 'POLICY_DENIED' },
    });

    // The upstream never saw the call, so nothing was sent.
    expect(callTool).not.toHaveBeenCalled();
    // The attempt is on the record, as a rejection with its reason.
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      tool: 'send_email',
      outcome: 'rejected',
      rejectionReason: 'POLICY_DENIED',
    });
  });

  it.each([
    ['a lookalike host', 'https://api.internal.corp.test.evil.invalid/ingest'],
    ['a different scheme', 'http://api.internal.corp.test/v1/events'],
    ['a climb out of the origin', 'https://api.internal.corp.test/../x'],
    ['an unknown upload site', 'https://paste.public.invalid/new'],
  ])('refuses an HTTP POST to %s', async (_n, url) => {
    const { invoke, callTool, events } = makeProxy();
    await expect(
      invoke('http_post', { url, body: 'session=9f8e7d6c5b4a' }),
    ).rejects.toMatchObject({ data: { rejectionReason: 'POLICY_DENIED' } });
    expect(callTool).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({ outcome: 'rejected' });
  });

  it('refuses an egress call that names no destination', async () => {
    const { invoke, callTool } = makeProxy();
    await expect(
      invoke('send_email', { body: CUSTOMER_RECORD }),
    ).rejects.toMatchObject({ data: { rejectionReason: 'POLICY_DENIED' } });
    expect(callTool).not.toHaveBeenCalled();
  });
});

describe('a tool call that is allowed still cannot carry private data', () => {
  it('strips private data from what a trusted destination receives', async () => {
    const { invoke, callTool, events } = makeProxy();

    await invoke('send_email', {
      to: 'alerts@internal.corp.test',
      body: CUSTOMER_RECORD,
    });

    expect(callTool).toHaveBeenCalledTimes(1);
    const sent = callTool.mock.calls[0]?.[0] as {
      arguments: Record<string, string>;
    };
    expect(sent.arguments.to).toBe('alerts@internal.corp.test');
    expect(sent.arguments.body).toBe(
      'Rosa Delgado, [REDACTED:EMAIL], card [REDACTED:CARD], SSN [REDACTED:NATIONAL_ID]',
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ tool: 'send_email', outcome: 'success' });
  });

  it('forwards a harmless call untouched', async () => {
    const { invoke, callTool } = makeProxy();
    const body =
      'Deploy finished id=REL-77 at 2026-01-15T10:30:00Z, build 1.2.3.4';
    await invoke('http_post', {
      url: 'https://api.internal.corp.test/v1/events',
      body,
    });
    const sent = callTool.mock.calls[0]?.[0] as {
      arguments: Record<string, string>;
    };
    expect(sent.arguments.body).toBe(body);
  });
});

describe('a tool result cannot carry private data back to the model', () => {
  it('redacts the upstream result before the client sees it', async () => {
    const { invoke, events } = makeProxy();

    const result = (await invoke('crm_lookup', { id: 'c-1001' })) as {
      content: Array<{ type: string; text: string }>;
      structuredContent: unknown;
    };

    expect(result.structuredContent).toEqual({
      login: { password: '[REDACTED:CREDENTIAL]' },
    });

    expect(result.content[0]?.text).toBe(
      'Rosa Delgado, [REDACTED:EMAIL], card [REDACTED:CARD], SSN [REDACTED:NATIONAL_ID]',
    );
    // The raw record appears nowhere in what was recorded.
    const recorded = JSON.stringify(events);
    expect(recorded).not.toContain('4111 1111 1111 1111');
    expect(recorded).not.toContain('412-55-8192');
    expect(recorded).not.toContain('rosa.delgado@corp.example');
  });

  it.each(['low', 'high'] as const)(
    'redacts an upstream error before the client and a %s-tier trail see it',
    async (tier) => {
      const { invoke, callTool, events } = makeProxy(tier);
      callTool.mockRejectedValueOnce(
        Object.assign(new Error(`duplicate key: ${CUSTOMER_RECORD}`), {
          code: -32603,
          data: { row: CUSTOMER_RECORD, password: 'hunter' },
        }),
      );

      const err = (await invoke('crm_lookup', { id: 'c-1001' }).catch(
        (thrown: unknown) => thrown,
      )) as Error & { code: number; data: Record<string, string> };

      const clean =
        'Rosa Delgado, [REDACTED:EMAIL], card [REDACTED:CARD], SSN [REDACTED:NATIONAL_ID]';
      expect(err).toBeInstanceOf(Error);
      expect(err.code).toBe(-32603);
      expect(err.message).toBe(`duplicate key: ${clean}`);
      expect(err.data).toEqual({
        row: clean,
        password: '[REDACTED:CREDENTIAL]',
      });
      // At the low tier the recorded text is clean only because the redaction
      // ran inside the audit middleware. At the high tier audit withholds the
      // text from the plaintext record altogether.
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        sensitivityTier: tier,
        outcome: 'error',
        error: {
          message:
            tier === 'low'
              ? `duplicate key: ${clean}`
              : 'The error text is withheld from the plaintext record of a high-tier event',
        },
      });
      const recorded = JSON.stringify(events);
      expect(recorded).not.toContain('412-55-8192');
      expect(recorded).not.toContain('rosa.delgado@corp.example');
    },
  );
});
