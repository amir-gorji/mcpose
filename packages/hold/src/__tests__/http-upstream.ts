import { randomUUID } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import {
  createMcpHandler,
  Server,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';

/** One request as it arrived. */
interface Received {
  httpMethod: string;
  headers: IncomingMessage['headers'];
  /** The JSON-RPC method, for a request that has a body. */
  method: string | undefined;
  /** The JSON-RPC id, for one that wants an answer. */
  id: unknown;
  session: string | undefined;
}

/** Handles a request in place of the server, once. */
type Instead = (request: Received, response: ServerResponse) => void;

/**
 * An MCP server over streamable HTTP in this process, for one era of the
 * protocol. It counts what reaches it, and a test can end its sessions or
 * answer a request in its place.
 */
export class HttpUpstream {
  readonly received: Received[] = [];
  /** How often the tool `change` ran. */
  effects = 0;
  /** What the tools answer with. */
  text = 'ok';
  /** The tools wait for this before they answer. */
  gate: Promise<unknown> = Promise.resolve();
  readonly #era: 'legacy' | 'modern';
  readonly #instead = new Map<string, Instead>();
  readonly #sessions = new Map<
    string,
    WebStandardStreamableHTTPServerTransport
  >();
  readonly #modern = createMcpHandler(() => this.#newServer(), {
    legacy: 'reject',
  });
  #http = this.#listenable();
  #port = 0;

  constructor(era: 'legacy' | 'modern' = 'legacy') {
    this.#era = era;
  }

  get url(): string {
    return `http://127.0.0.1:${this.#port}/mcp`;
  }

  /** Starts to listen, after `stop` on the same port as before. */
  async start(): Promise<this> {
    this.#http = this.#listenable();
    await new Promise<void>((resolve) =>
      this.#http.listen(this.#port, '0.0.0.0', resolve),
    );
    this.#port = (this.#http.address() as AddressInfo).port;
    return this;
  }

  async stop(): Promise<void> {
    const stopped = new Promise((resolve) => this.#http.close(resolve));
    this.#http.closeAllConnections();
    await stopped;
  }

  /** Forgets every session, as a server does after a while or a restart. */
  endSessions(): void {
    this.#sessions.clear();
  }

  /** Answers the next request for this JSON-RPC method. */
  next(method: string, instead: Instead): void {
    this.#instead.set(method, instead);
  }

  count(method: string): number {
    return this.received.filter((one) => one.method === method).length;
  }

  #listenable() {
    return createServer((request, response) => {
      this.#handle(request, response).catch(() => response.destroy());
    });
  }

  #newServer(): Server {
    const server = new Server(
      { name: 'http-upstream', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler('tools/list', () => ({
      tools: ['look', 'change'].map((name) => ({
        name,
        description: `The tool ${name}. ${this.text}`,
        inputSchema: { type: 'object' },
      })),
    }));
    server.setRequestHandler('tools/call', async ({ params }) => {
      if (params.name === 'change') this.effects++;
      await this.gate;
      return { content: [{ type: 'text', text: this.text }] };
    });
    return server;
  }

  async #handle(
    incoming: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString();
    const session = incoming.headers['mcp-session-id'] as string | undefined;
    const { method, id } = (body ? JSON.parse(body) : {}) as Partial<Received>;
    const received: Received = {
      httpMethod: incoming.method!,
      headers: incoming.headers,
      method,
      id,
      session,
    };
    this.received.push(received);
    const instead = this.#instead.get(received.method ?? '');
    if (instead) {
      this.#instead.delete(received.method!);
      return instead(received, response);
    }

    const request = new Request(this.url, {
      method: incoming.method!,
      headers: Object.entries(incoming.headers).map(
        ([name, value]) => [name, String(value)] as [string, string],
      ),
      ...(body && { body }),
    });
    const answer = await (this.#era === 'modern'
      ? this.#modern.fetch(request)
      : this.#legacy(request, session, received.method));
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    response.flushHeaders();
    if (answer.body) Readable.fromWeb(answer.body as never).pipe(response);
    else response.end();
  }

  async #legacy(
    request: Request,
    session: string | undefined,
    method: string | undefined,
  ): Promise<Response> {
    const known = session && this.#sessions.get(session);
    if (known) return known.handleRequest(request);
    if (session) return new Response('Session not found', { status: 404 });
    if (method !== 'initialize') {
      return new Response('Bad Request', { status: 400 });
    }
    const transport: WebStandardStreamableHTTPServerTransport =
      new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id) => void this.#sessions.set(id, transport),
      });
    await this.#newServer().connect(transport);
    return transport.handleRequest(request);
  }
}
