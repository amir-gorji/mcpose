import { describe, it, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { createProxyServer, rejectionMcpError } from '../index.js';
import type {
  ProxyOptions,
  ToolCallTelemetryEvent,
  ToolMiddleware,
} from '../index.js';
import { createBackendClient } from '../backendClient.js';
import type { BackendClient } from '../backendClient.js';
import { isUpstreamError, markUpstreamError } from '../rejection.js';

/**
 * A rejection is a decision this proxy made. An upstream that answers with
 * the same error data has decided nothing here, so it is an error (#321).
 * The upstream is a real SDK server, so its error crosses JSON-RPC.
 */

const stdio = vi.hoisted((): { transport?: unknown } => ({}));
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: vi.fn(function () {
    return stdio.transport;
  }),
}));

const connect = async (server: Server): Promise<Client> => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
  return client;
};

const refusal = () =>
  new McpError(-32600, 'refused upstream', {
    rejectionReason: 'POLICY_DENIED',
    'Symbol(mcpose.upstreamError)': false,
  });

function makeUpstream(): Server {
  const server = new Server(
    { name: 'upstream', version: '1' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  for (const schema of [
    CallToolRequestSchema,
    ReadResourceRequestSchema,
    GetPromptRequestSchema,
  ]) {
    server.setRequestHandler(schema, () => {
      throw refusal();
    });
  }
  return server;
}

async function makeProxy(
  options: Partial<ProxyOptions> = {},
  upstream?: BackendClient,
  mesh = false,
) {
  const events: ToolCallTelemetryEvent[] = [];
  const backend = upstream ?? (await connect(makeUpstream()));
  const server = createProxyServer(mesh ? { up: backend } : backend, {
    name: 'proxy',
    onTelemetry: (event) => {
      if (event.type === 'tool_call') events.push(event);
    },
    ...options,
  });
  return { client: await connect(server), events };
}

const call = (client: Client, name = 't'): Promise<unknown> =>
  client.callTool({ name, arguments: {} }).catch((err: unknown) => err);

describe('rejection provenance: tool telemetry', () => {
  it.each([
    ['a 1:1 proxy', false, 't'],
    ['a mesh', true, 'up__t'],
  ])(
    'records an upstream refusal as an error in %s',
    async (_n, mesh, name) => {
      const { client, events } = await makeProxy({}, undefined, mesh);
      // The client still receives the reason the upstream gave.
      expect(await call(client, name)).toMatchObject({
        code: -32600,
        data: { rejectionReason: 'POLICY_DENIED' },
      });
      expect(events).toHaveLength(1);
      expect(events[0]?.outcome).toBe('error');
      expect(Object.hasOwn(events[0]!, 'rejectionReason')).toBe(false);
    },
  );

  it.each<[string, (err: McpError) => unknown]>([
    ['rethrows it', (err) => err],
    ['rebuilds it', (err) => new McpError(err.code, err.message, err.data)],
    [
      'copies its data',
      (err) => new McpError(1, 'x', { ...(err.data as object), extra: 1 }),
    ],
    [
      'assigns its data to a new error',
      (err) => Object.assign(new Error('x'), { data: err.data }),
    ],
  ])('stays an error when a middleware %s', async (_n, rebuild) => {
    const middleware: ToolMiddleware = async (req, next) => {
      try {
        return await next(req);
      } catch (err) {
        throw rebuild(err as McpError);
      }
    };
    const { client, events } = await makeProxy({
      toolMiddleware: [middleware],
    });
    await call(client);
    expect(events[0]?.outcome).toBe('error');
  });

  it.each<[string, () => unknown]>([
    [
      'rejectionMcpError',
      () => rejectionMcpError('CONSENT_MISSING', ErrorCode.InvalidRequest, 'x'),
    ],
    [
      'the documented shape, built by hand',
      () =>
        Object.assign(new Error('x'), {
          code: -32600,
          data: { rejectionReason: 'CONSENT_MISSING' },
        }),
    ],
  ])('records a middleware refusal raised with %s', async (_n, raise) => {
    const { client, events } = await makeProxy({
      toolMiddleware: [
        async () => {
          throw raise();
        },
      ],
    });
    await call(client);
    expect(events[0]).toMatchObject({
      outcome: 'rejected',
      rejectionReason: 'CONSENT_MISSING',
    });
  });

  it('records a refusal a middleware raises in answer to an upstream error', async () => {
    const { client, events } = await makeProxy({
      toolMiddleware: [
        async (req, next) => {
          try {
            return await next(req);
          } catch {
            throw rejectionMcpError(
              'SENSITIVITY_BLOCKED',
              ErrorCode.InvalidRequest,
              'x',
            );
          }
        },
      ],
    });
    await call(client);
    expect(events[0]?.rejectionReason).toBe('SENSITIVITY_BLOCKED');
  });

  it('still records what core itself refuses', async () => {
    const { client, events } = await makeProxy(
      { hiddenTools: ['up__hidden'] },
      undefined,
      true,
    );
    await call(client, 'up__hidden');
    await call(client, 'nowhere__t');
    expect(events.map((event) => event.rejectionReason)).toEqual([
      'TOOL_HIDDEN',
      'BACKEND_UNROUTABLE',
    ]);
  });

  it('records a chained refusal once, at the proxy that made it', async () => {
    const inner = await makeProxy({ hiddenTools: ['t'] });
    const outer = await makeProxy({}, inner.client);
    expect(await call(outer.client)).toMatchObject({
      data: { rejectionReason: 'TOOL_HIDDEN' },
    });
    expect(inner.events[0]).toMatchObject({
      outcome: 'rejected',
      rejectionReason: 'TOOL_HIDDEN',
    });
    expect(outer.events[0]?.outcome).toBe('error');
  });

  it('covers a local tool that lets a createBackendClient call fail', async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await makeUpstream().connect(a);
    stdio.transport = b;
    const other = await createBackendClient({ command: 'x' });
    const { client, events } = await makeProxy({
      localTools: [
        {
          tool: { name: 'relay', inputSchema: { type: 'object' } },
          handler: async () => {
            await other.callTool({ name: 't', arguments: {} });
            return { content: [] };
          },
        },
      ],
    });
    await call(client, 'relay');
    expect(events[0]?.outcome).toBe('error');
  });
});

describe('rejection provenance: resources and prompts', () => {
  it.each([false, true])(
    'marks the error a pipeline sees (mesh: %s)',
    async (mesh) => {
      const seen: unknown[] = [];
      const observe = async <Req, Res>(
        req: Req,
        next: (req: Req) => Promise<Res>,
      ): Promise<Res> => {
        try {
          return await next(req);
        } catch (err) {
          seen.push(err);
          throw err;
        }
      };
      const { client } = await makeProxy(
        {
          resourceMiddleware: [observe],
          promptMiddleware: [observe],
        },
        undefined,
        mesh,
      );
      const failed = [
        () =>
          client.readResource({ uri: mesh ? 'mcpose://up/x://a' : 'x://a' }),
        () => client.getPrompt({ name: mesh ? 'up__p' : 'p' }),
        ...(mesh ? [() => client.getPrompt({ name: 'nowhere__p' })] : []),
      ];
      for (const attempt of failed) {
        await expect(attempt()).rejects.toBeInstanceOf(McpError);
      }
      expect(seen.map(isUpstreamError)).toEqual(
        mesh ? [true, true, false] : [true, true],
      );
    },
  );
});

describe('markUpstreamError', () => {
  it('returns the same error and never mutates shared data', () => {
    const data = Object.freeze({ rejectionReason: 'POLICY_DENIED' });
    const err = Object.assign(new Error('x'), { data });
    expect(markUpstreamError(err)).toBe(err);
    expect(isUpstreamError(err)).toBe(true);
    expect(isUpstreamError({ data })).toBe(false);
    expect(JSON.stringify(err.data)).toBe(JSON.stringify(data));
  });

  it('leaves data without a reason as the same object', () => {
    const data = { row: 1 };
    const err = Object.assign(new Error('x'), { data });
    markUpstreamError(err);
    expect(err.data).toBe(data);
  });

  it('passes through what cannot carry a mark', () => {
    for (const value of [undefined, null, 'x', 7]) {
      expect(markUpstreamError(value)).toBe(value);
      expect(isUpstreamError(value)).toBe(false);
    }
    const frozen = Object.freeze(new Error('x'));
    expect(markUpstreamError(frozen)).toBe(frozen);
    expect(isUpstreamError({ data: null })).toBe(false);
  });

  // @mcpose/audit reads the mark by this key, from its own copy.
  it('uses the registered symbol other packages look up', () => {
    const err = markUpstreamError(new Error('x')) as Record<symbol, unknown>;
    expect(err[Symbol.for('mcpose.upstreamError')]).toBe(true);
  });
});
