import {
  Client,
  type Implementation,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  type Tool,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { canonicalJson } from '../canonical.js';
import { sha256Hex } from '../digest.js';
import type { Observation } from '../engine/engine.js';
import { version } from '../index.js';
import { LONGEST_TIMER_MS } from '../policy/schema.js';

/**
 * The server that is wrapped could not be started, or it is gone. The wrapper
 * then ends too, so its client notices and can start both again.
 */
export class UpstreamError extends Error {
  override name = 'UpstreamError';
}

interface CallOptions {
  /** How long to wait for the answer, whatever the client's patience is. */
  readonly timeoutMs: number;
  /** Asked right before the request is written. If so, it is not. */
  readonly isLate?: () => boolean;
  /** Cancels the request at the upstream. Left out when nothing may. */
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: ((progress: Progress) => void) | undefined;
}

export interface Progress {
  readonly progress: number;
  readonly total?: number | undefined;
  readonly message?: string | undefined;
}

/** The connection to the one server that is wrapped. */
export interface Upstream {
  /** What the server says about itself. Untrusted. */
  readonly server: Implementation | undefined;
  readonly instructions: string | undefined;
  /** Resolves when the connection ends, whoever ended it. */
  readonly closed: Promise<void>;
  /** Every tool, as the server lists them now. */
  listTools(signal?: AbortSignal): Promise<Tool[]>;
  /** Whether the server had the tool when it last listed them. */
  has(tool: string): boolean;
  /** The digest of a tool as the server last listed it. */
  definitionDigest(tool: string): string;
  /** What the server says about a tool, in that same list. Untrusted. */
  description(tool: string): string | undefined;
  /** Sends one tool call, once. Does not throw. */
  call(
    params: {
      readonly name: string;
      readonly arguments?: unknown;
    },
    options: CallOptions,
  ): Promise<Observation>;
  /** Called after the server announced a change and was asked for its tools. */
  onToolsChanged: (() => void) | undefined;
  close(): Promise<void>;
}

/** Long enough for a server that answers, and only then waits for a silent one. */
const PROBE_TIMEOUT_MS = 10_000;

/**
 * After a pause of this process, its timers fire before it reads what arrived
 * in the meantime. This leaves time to read an answer that is there already.
 */
const READ_GRACE_MS = 250;

/** Starts the server as a child process and connects to it. */
export async function connectUpstream(
  command: readonly string[],
  env: NodeJS.ProcessEnv,
  diagnose: (text: string) => void,
): Promise<Upstream> {
  const [file = '', ...args] = command;
  const transport = new StdioClientTransport({
    command: file,
    args,
    env: childEnvironment(env),
  });
  const client = new Client(
    { name: '@mcpose/hold', version },
    {
      // Nothing is declared: no elicitation, no sampling and no roots.
      capabilities: {},
      versionNegotiation: {
        mode: 'auto',
        probe: { timeoutMs: PROBE_TIMEOUT_MS },
      },
      inputRequired: { autoFulfill: false },
      // The default logger writes some levels to standard output.
      logger: { warn: (...parts) => diagnose(parts.map(String).join(' ')) },
      listChanged: {
        tools: {
          autoRefresh: false,
          debounceMs: 0,
          onChanged: () => void refresh(),
        },
      },
    },
  );
  client.onerror = (error) => diagnose(`the server: ${error.message}`);
  let connected = true;
  const closed = new Promise<void>((resolve) => {
    client.onclose = () => {
      connected = false;
      resolve();
    };
  });

  const listed = new Map<string, { digest: string; tool: Tool }>();
  const listTools = async (signal?: AbortSignal): Promise<Tool[]> => {
    const { tools } = await client.listTools(undefined, {
      cacheMode: 'refresh',
      ...(signal && { signal }),
    });
    listed.clear();
    for (const tool of tools) {
      listed.set(tool.name, { digest: digestOf(tool), tool });
    }
    return tools;
  };

  const upstream: Upstream = {
    server: undefined,
    instructions: undefined,
    closed,
    listTools,
    has: (tool) => listed.has(tool),
    definitionDigest: (tool) =>
      listed.get(tool)?.digest ?? digestOf({ name: tool }),
    description: (tool) => listed.get(tool)?.tool.description,
    async call(params, { timeoutMs, signal, onProgress, isLate }) {
      if (!connected) return { seen: 'not-written' };
      if (signal?.aborted) return { seen: 'cancelled' };
      // Nothing between here and the write may wait.
      if (isLate?.()) return { seen: 'too-late' };

      const request = new AbortController();
      let ended: 'timeout' | 'cancelled' | undefined;
      const end = (why: 'timeout' | 'cancelled') => {
        ended ??= why;
        request.abort();
      };
      const cancel = () => end('cancelled');
      signal?.addEventListener('abort', cancel, { once: true });
      let timer = setTimeout(() => {
        timer = setTimeout(end, READ_GRACE_MS, 'timeout');
      }, timeoutMs);
      try {
        // Not `callTool`: that checks the result against the output schema,
        // and a wrapper must not turn an answer into an error.
        const { _meta, ...result } = await client.request(
          {
            method: 'tools/call',
            params: {
              name: params.name,
              ...(params.arguments !== undefined && {
                arguments: params.arguments,
              }),
            },
          },
          {
            // The time limit is the one above, and not the SDK's own.
            timeout: LONGEST_TIMER_MS,
            signal: request.signal,
            ...(onProgress && { onprogress: onProgress }),
          },
        );
        return { seen: 'result', result };
      } catch (error) {
        return ended && !ProtocolError.isInstance(error)
          ? { seen: ended }
          : observe(error);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
      }
    },
    onToolsChanged: undefined,
    close: () => client.close(),
  };

  async function refresh(): Promise<void> {
    try {
      await listTools();
    } catch (error) {
      diagnose(`the server's tools could not be listed: ${String(error)}`);
    }
    upstream.onToolsChanged?.();
  }

  try {
    await client.connect(transport);
    await listTools();
  } catch (error) {
    await client.close();
    throw new UpstreamError(
      `the server could not be started: ${(error as Error).message}`,
      { cause: error },
    );
  }
  return Object.assign(upstream, {
    server: client.getServerVersion(),
    instructions: client.getInstructions(),
  });
}

/** What an error from the SDK says about the call. */
function observe(error: unknown): Observation {
  if (ProtocolError.isInstance(error)) {
    const { code, message, data } = error;
    return {
      seen: 'error',
      error: { code, message, ...(data !== undefined && { data }) },
    };
  }
  if (!SdkError.isInstance(error)) return { seen: 'unreadable' };
  switch (error.code) {
    case SdkErrorCode.NotConnected:
      return { seen: 'not-written' };
    case SdkErrorCode.ConnectionClosed:
      return { seen: 'disconnect' };
    case SdkErrorCode.UnsupportedResultType:
      return (error.data as { resultType?: unknown })?.resultType ===
        'input_required'
        ? { seen: 'input-required' }
        : { seen: 'unreadable' };
    default:
      return { seen: 'unreadable' };
  }
}

/**
 * SHA-256 over the parts of a tool that say what it is. A tool that the server
 * does not list has only its name.
 */
function digestOf(tool: Pick<Tool, 'name'> & Partial<Tool>): string {
  const { name, description, inputSchema, outputSchema, annotations } = tool;
  return sha256Hex(
    canonicalJson({
      name,
      description,
      inputSchema,
      outputSchema,
      annotations,
    }),
  );
}

/**
 * The server gets the environment that it would have without the wrapper, and
 * not the settings that say where the wrapper's own keys are.
 */
function childEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !entry[0].startsWith('MCPOSE_HOLD_'),
    ),
  );
}
