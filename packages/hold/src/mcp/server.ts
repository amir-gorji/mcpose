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
import type { Engine } from '../engine/engine.js';
import { isObject } from '../json.js';
import type { Progress, Upstream } from './upstream.js';

export interface ClientSideOptions {
  readonly upstream: Upstream;
  /** The name to give when the upstream gives none. */
  readonly upstreamName: string;
  readonly engine: Pick<Engine, 'call' | 'offered'>;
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
  const { upstream, upstreamName, engine, diagnose } = options;
  const inProgress = new Set<Promise<unknown>>();
  /** Aborted when no new call is taken and no held one waits any longer. */
  const finishing = new AbortController();
  /** The one that talks to the client. A first one can be a mere probe. */
  let current: Server | undefined;

  const answer = async (
    params: {
      name: string;
      arguments?: unknown;
    },
    context: ServerContext,
  ): Promise<CallToolResult> => {
    const { mcpReq } = context;
    const progressToken = mcpReq._meta?.progressToken;
    /** How often the client was told that its call is held. */
    let held = 0;
    const onProgress =
      progressToken === undefined
        ? undefined
        : ({ progress, total, ...rest }: Progress) => {
            if (mcpReq.signal.aborted) return;
            // What the server counts goes on from there: progress never falls.
            const params = {
              ...rest,
              progress: progress + held,
              ...(total !== undefined && { total: total + held }),
              progressToken,
            };
            mcpReq
              .notify({ method: 'notifications/progress', params })
              .catch((error: unknown) => diagnose(String(error)));
          };
    const { name } = params;
    const reply = await engine.call(
      { tool: name, arguments: params.arguments, hasMore: hasMore(context) },
      ({ arguments: args, cancellable, timeoutMs, isLate }) =>
        upstream.call(
          { name, arguments: args },
          {
            timeoutMs,
            isLate,
            onProgress,
            signal: cancellable ? mcpReq.signal : undefined,
          },
        ),
      {
        signal: AbortSignal.any([mcpReq.signal, finishing.signal]),
        onHeld:
          onProgress &&
          (() => {
            onProgress({ progress: 0, message: 'Held for approval.' });
            held++;
          }),
      },
    );
    if ('error' in reply) {
      const { code, message, data } = reply.error;
      throw new ProtocolError(code, message, data);
    }
    return reply.result as CallToolResult;
  };

  const handleCall = (
    params: Parameters<typeof answer>[0],
    context: ServerContext,
  ): CallToolResult | Promise<CallToolResult> => {
    if (finishing.signal.aborted) {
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
      tools: engine.offered(await upstream.listTools()),
    }));
    server.setRequestHandler('tools/call', ({ params }, context) =>
      handleCall(params, context),
    );
    // The SDK answers such a call before its handler, and then no record would
    // show it.
    server.use('tools/call', (request, context, next) => {
      const { name, arguments: args } = request.params ?? {};
      const odd =
        typeof name === 'string' &&
        ((args !== undefined && !isObject(args)) || hasMore(context));
      return odd
        ? handleCall({ name, arguments: args }, context)
        : next(request, context);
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
      finishing.abort();
      await Promise.allSettled(inProgress);
      // A reply is written in the turn after its handler is done.
      await new Promise((resolve) => setImmediate(resolve));
      await handle.close();
    },
  };
}

/** Whether the client sent answers to questions that nobody asked it. */
const hasMore = ({ mcpReq }: ServerContext): boolean =>
  mcpReq.inputResponses !== undefined || mcpReq.requestState() !== undefined;
