/**
 * Backend MCP client factory.
 * Modes: stdio (spawns child process) or HTTP/SSE (connects to running server).
 */
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {
  AnySchema,
  SchemaOutput,
} from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ClientRequest } from '@modelcontextprotocol/sdk/types.js';
import { markUpstreamError } from './rejection.js';
import { VERSION } from './version.js';

/** Backend connection config. */
export interface BackendConfig {
  /** Shell command to spawn backend (e.g. `"node"`). Required if no `url`. */
  command?: string;
  /** Args passed to command (e.g. `["/path/to/server.mjs"]`). */
  args?: string[];
  /** HTTP/SSE URL of running backend. Takes precedence over stdio. */
  url?: string;
  /** Custom HTTP headers sent on every request to the backend (HTTP/SSE only). */
  headers?: Record<string, string>;
  /** OAuth provdider for interactive/browser auth + transparent token refresh (HHT/SSE only). */
  authProvider?: OAuthClientProvider;
}

export type BackendClient = Client;

/**
 * Marks every failed request as an upstream error (ADR-0024). The proxy marks
 * the calls it forwards itself, so this covers the ones a local tool handler
 * makes on a client of its own and lets fail.
 */
class MarkingClient extends Client {
  override async request<T extends AnySchema>(
    request: ClientRequest,
    resultSchema: T,
    options?: RequestOptions,
  ): Promise<SchemaOutput<T>> {
    try {
      return await super.request(request, resultSchema, options);
    } catch (err) {
      throw markUpstreamError(err);
    }
  }
}

/**
 * Creates and connects an MCP client to the backend.
 * @throws If neither `command` nor `url` provided, or connection fails.
 */
export async function createBackendClient(
  config: BackendConfig,
): Promise<BackendClient> {
  if (!config.command && !config.url) {
    throw new Error(
      'mcpose: either command or url must be provided in BackendConfig',
    );
  }

  const client = new MarkingClient(
    { name: 'mcpose-backend', version: VERSION },
    { capabilities: {} },
  );

  const transport = config.url
    ? getHttpTransport(config.url, config.headers, config.authProvider)
    : new StdioClientTransport({
        command: config.command!,
        args: config.args ?? [],
      });

  // The SDK's own transports are not assignable to its own `Transport`
  // interface under `exactOptionalPropertyTypes` (the interface declares
  // `sessionId?: string`, the implementations `sessionId: string | undefined`).
  // Purely a declaration mismatch upstream — the value is a real Transport.
  await client.connect(transport);
  return client;
}

const getHttpTransport = (
  urlString: string,
  headers?: Record<string, string>,
  authProvider?: OAuthClientProvider,
) => {
  const url = new URL(urlString);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(
      `mcpose: unsupported URL protocol "${url.protocol}" — only http: and https: are allowed`,
    );
  }
  const opts: Partial<StreamableHTTPClientTransportOptions> = {};
  if (headers) {
    opts.requestInit = { headers };
  }
  if (authProvider) {
    opts.authProvider = authProvider;
  }
  return new StreamableHTTPClientTransport(url, opts);
};
