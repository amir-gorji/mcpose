import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as http from 'node:http';
import {
  Client,
  SdkErrorCode,
  StreamableHTTPClientTransport,
  type ClientOptions,
} from '@modelcontextprotocol/client';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import type { BackendClient } from '../backendClient.js';
import { startHttpProxy } from '../core.js';
import { closeServer, getPort, makeMockBackend } from './_helpers.js';

// The core README section "Protocol revisions" names the tests in this file.
// When one of them changes, change that section and ADR-0028 with it.

const NEWEST_SERVED = '2025-11-25';
const SESSIONLESS = '2026-07-28';

const servers: http.Server[] = [];
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(servers.splice(0).map(closeServer));
});

interface Proxy {
  url: URL;
  backend: BackendClient;
  /** The session id the pipeline saw, one entry per governed request. */
  seen: [method: string, sessionId: string | undefined][];
}

async function start(): Promise<Proxy> {
  const seen: Proxy['seen'] = [];
  const backend = makeMockBackend({ capabilities: { tools: {} } });
  vi.mocked(backend.listTools).mockResolvedValue({
    tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
  });
  vi.mocked(backend.callTool).mockResolvedValue({
    content: [{ type: 'text', text: 'pong' }],
  });
  const server = await startHttpProxy(
    backend,
    {
      name: 'revision-test',
      listToolsMiddleware: [
        (req, next, ctx) => {
          seen.push(['tools/list', ctx.sessionId]);
          return next(req);
        },
      ],
      toolMiddleware: [
        (req, next, ctx) => {
          seen.push(['tools/call', ctx.sessionId]);
          return next(req);
        },
      ],
    },
    { port: 0, path: '/mcp', onError: () => undefined },
  );
  servers.push(server);
  return {
    url: new URL(`http://127.0.0.1:${getPort(server)}/mcp`),
    backend,
    seen,
  };
}

function secondMajorClient(options: ClientOptions): Client {
  const client = new Client({ name: 'second-major', version: '0' }, options);
  clients.push(client);
  return client;
}

/** One raw POST, so the wire answer is visible and not the client's reading. */
async function post(
  url: URL,
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<{ status: number; sessionId: string | null; body: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return {
    status: res.status,
    sessionId: res.headers.get('mcp-session-id'),
    body: await res.text(),
  };
}

const initialize = (url: URL, protocolVersion: string) =>
  post(
    url,
    'initialize',
    {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'raw', version: '0' },
    },
    {},
  );

/** What revision 2026-07-28 puts on every request instead of a handshake. */
const SESSIONLESS_HEADERS = { 'mcp-protocol-version': SESSIONLESS };
const SESSIONLESS_PARAMS = {
  _meta: {
    'io.modelcontextprotocol/protocolVersion': SESSIONLESS,
    'io.modelcontextprotocol/clientCapabilities': {},
  },
};

describe('protocol revisions (#343)', () => {
  it('serves nothing newer than 2025-11-25', () => {
    expect(LATEST_PROTOCOL_VERSION).toBe(NEWEST_SERVED);
  });

  it.each(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])(
    'serves a client that asks for %s',
    async (revision) => {
      const { url } = await start();
      const answer = await initialize(url, revision);
      expect(answer.status).toBe(200);
      expect(answer.body).toContain(`"protocolVersion":"${revision}"`);
      expect(answer.sessionId).toBeTruthy();
    },
  );

  it.each<[string, ClientOptions]>([
    ['default', {}],
    ['automatic negotiation', { versionNegotiation: { mode: 'auto' } }],
  ])(
    'serves a second-major client in its %s mode, on one session',
    async (_mode, options) => {
      const { url, seen } = await start();
      const client = secondMajorClient(options);
      const transport = new StreamableHTTPClientTransport(url);
      await client.connect(transport);

      expect(client.getNegotiatedProtocolVersion()).toBe(NEWEST_SERVED);
      const sessionId = transport.sessionId;
      expect(sessionId).toBeTruthy();

      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(['echo']);
      const result = await client.callTool({ name: 'echo', arguments: {} });
      expect(result.content).toEqual([{ type: 'text', text: 'pong' }]);

      expect(seen).toEqual([
        ['tools/list', sessionId],
        ['tools/call', sessionId],
      ]);
      expect(transport.sessionId).toBe(sessionId);
    },
  );

  it('answers an initialize that asks for 2026-07-28 with 2025-11-25', async () => {
    const { url } = await start();
    const answer = await initialize(url, SESSIONLESS);
    expect(answer.status).toBe(200);
    expect(answer.body).toContain(`"protocolVersion":"${NEWEST_SERVED}"`);
  });

  it('refuses a client that speaks only 2026-07-28', async () => {
    const { url, seen } = await start();
    const client = secondMajorClient({
      versionNegotiation: { mode: { pin: SESSIONLESS } },
    });
    await expect(
      client.connect(new StreamableHTTPClientTransport(url)),
    ).rejects.toMatchObject({ code: SdkErrorCode.EraNegotiationFailed });
    expect(seen).toEqual([]);
  });

  it('refuses a 2026-07-28 request that has no session', async () => {
    const { url, backend, seen } = await start();
    const answer = await post(
      url,
      'tools/call',
      { ...SESSIONLESS_PARAMS, name: 'echo', arguments: {} },
      SESSIONLESS_HEADERS,
    );
    expect(answer.status).toBe(400);
    expect(answer.sessionId).toBeNull();
    expect(JSON.parse(answer.body)).toMatchObject({
      error: { code: -32000, message: 'Bad Request: Server not initialized' },
    });
    expect(seen).toEqual([]);
    expect(backend.callTool).not.toHaveBeenCalled();
  });

  it('refuses a 2026-07-28 request on an open session, naming the revisions it serves', async () => {
    const { url, backend, seen } = await start();
    const { sessionId } = await initialize(url, NEWEST_SERVED);
    const answer = await post(
      url,
      'tools/call',
      { ...SESSIONLESS_PARAMS, name: 'echo', arguments: {} },
      { ...SESSIONLESS_HEADERS, 'mcp-session-id': sessionId! },
    );
    expect(answer.status).toBe(400);
    const { error } = JSON.parse(answer.body) as {
      error: { code: number; message: string };
    };
    expect(error.code).toBe(-32000);
    expect(error.message).toContain(
      `Unsupported protocol version: ${SESSIONLESS} (supported versions: ${NEWEST_SERVED},`,
    );
    expect(seen).toEqual([]);
    expect(backend.callTool).not.toHaveBeenCalled();
  });
});
