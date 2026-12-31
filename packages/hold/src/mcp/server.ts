import {
  type CallToolResult,
  ProtocolError,
  Server,
  type ServerContext,
} from '@modelcontextprotocol/server';
import {
  serveStdio,
  StdioServerTransport,
} from '@modelcontextprotocol/server/stdio';
import type { Reply, Send } from '../engine/engine.js';
import type { Progress, Upstream } from './upstream.js';

export interface ClientSideOptions {
  readonly upstream: Upstream;
  /** The name to give when the upstream gives none. */
  readonly upstreamName: string;
  readonly timeoutMs: number;
  readonly call: (
    params: {
      readonly name: string;
      readonly arguments: Readonly<Record<string, unknown>> | undefined;
    },
    send: Send,
  ) => Promise<Reply>;
  readonly diagnose: (text: string) => void;
}

export interface ClientSide {
  /** Resolves when the client is gone. */
  readonly closed: Promise<void>;
  /**
   * Refuses new calls, waits until every call in progress has its record and
   * its reply, and closes the connection.
   */
  finish(): Promise<void>;
}

/**
 * Serves the client over standard input and output. It offers tools and
 * nothing else, and says of itself what the upstream says.
 */
export function serveClient(options: ClientSideOptions): ClientSide {
  const { upstream, upstreamName, timeoutMs, call, diagnose } = options;
  const inProgress = new Set<Promise<unknown>>();
  let finishing = false;
  /** The one that talks to the client. A first one can be a mere probe. */
  let current: Server | undefined;

  const answer = async (
    params: {
      name: string;
      arguments?: Record<string, unknown> | undefined;
    },
    { mcpReq }: ServerContext,
  ): Promise<CallToolResult> => {
    const progressToken = mcpReq._meta?.progressToken;
    const onProgress =
      progressToken === undefined
        ? undefined
        : (progress: Progress) => {
            if (mcpReq.signal.aborted) return;
            mcpReq
              .notify({
                method: 'notifications/progress',
                params: { ...progress, progressToken },
              })
              .catch((error: unknown) => diagnose(String(error)));
          };
    const { name, arguments: args } = params;
    const reply = await call({ name, arguments: args }, ({ cancellable }) =>
      upstream.call(
        { name, arguments: args },
        {
          timeoutMs,
          onProgress,
          signal: cancellable ? mcpReq.signal : undefined,
        },
      ),
    );
    if ('error' in reply) {
      const { code, message, data } = reply.error;
      throw new ProtocolError(code, message, data);
    }
    return reply.result as CallToolResult;
  };

  const newServer = (): Server => {
    const server = new Server(
      upstream.server ?? { name: upstreamName, version: '0.0.0' },
      {
        capabilities: { tools: { listChanged: true } },
        ...(upstream.instructions !== undefined && {
          instructions: upstream.instructions,
        }),
      },
    );
    server.setRequestHandler('tools/list', async () => ({
      tools: await upstream.listTools(),
    }));
    server.setRequestHandler('tools/call', ({ params }, context) => {
      if (finishing) {
        return {
          content: [
            {
              type: 'text',
              text: 'This call was not sent: the server is stopping.',
            },
          ],
          isError: true,
        };
      }
      const answered = answer(params, context);
      inProgress.add(answered);
      const done = () => void inProgress.delete(answered);
      answered.then(done, done);
      return answered;
    });
    current = server;
    return server;
  };

  const transport = new StdioServerTransport();
  const handle = serveStdio(newServer, {
    transport,
    onerror: (error) => diagnose(`the client: ${error.message}`),
  });
  const { onclose } = transport;
  const closed = new Promise<void>((resolve) => {
    transport.onclose = () => {
      onclose?.();
      resolve();
    };
  });
  upstream.onToolsChanged = () => {
    current
      ?.sendToolListChanged()
      .catch((error: unknown) => diagnose(String(error)));
  };

  return {
    closed,
    async finish() {
      finishing = true;
      await Promise.allSettled(inProgress);
      // A reply is written in the turn after its handler is done.
      await new Promise((resolve) => setImmediate(resolve));
      await handle.close();
    },
  };
}
