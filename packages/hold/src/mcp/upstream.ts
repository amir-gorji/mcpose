import {
  Client,
  type Implementation,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  type Tool,
  type Transport,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { canonicalJson } from '../canonical.js';
import { sha256Hex } from '../digest.js';
import type { Observation } from '../engine/engine.js';
import { version } from '../index.js';
import { LONGEST_TIMER_MS } from '../policy/schema.js';
import { quote } from '../text.js';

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
  /**
   * Whether the server had the tool when it last listed them. A name that it
   * gave to more than one tool does not count: nobody can tell which is meant.
   */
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

/** One way to reach a server. */
export interface Route {
  newTransport(): Transport;
  /** What an error that is not the server's own answer says about a call. */
  observe(error: unknown): Observation;
  /** An error in words that can be printed. */
  describe(error: unknown): string;
  /**
   * For a route on which the server can end a session while the connection
   * looks good.
   */
  readonly sessions?: {
    /** How long to trust a session that nothing was heard from. */
    readonly checkAfterMs: number;
    /** Whether the server said that it does not know the session any more. */
    hasEnded(error: unknown): boolean;
    /** Tells the server that a session is not needed any more. */
    end(transport: Transport): Promise<void>;
  };
}

/** Starts the server as a child process and connects to it. */
export function connectUpstream(
  command: readonly string[],
  env: NodeJS.ProcessEnv,
  diagnose: (text: string) => void,
): Promise<Upstream> {
  const [file = '', ...args] = command;
  return connect(
    {
      newTransport: () =>
        new StdioClientTransport({
          command: file,
          args,
          env: childEnvironment(env),
        }),
      observe,
      describe: (error) => (error as Error).message,
    },
    diagnose,
  );
}

/** Connects to a server and lists its tools. */
export async function connect(
  route: Route,
  diagnose: (text: string) => void,
): Promise<Upstream> {
  const { sessions } = route;
  let connected = true;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => (resolveClosed = resolve));
  let client: Client;
  /** Clients of ended sessions, which calls may still wait on. */
  let retired: Client[] = [];
  let inFlight = 0;
  let heardAt = 0;
  let sessionEnded = false;
  let renewal: Promise<void> | undefined;
  let closing = false;

  const open = async (): Promise<void> => {
    const opened = new Client(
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
    opened.onerror = (error) =>
      diagnose(`the server: ${route.describe(error)}`);
    opened.onclose = () => {
      if (opened !== client) return;
      connected = false;
      resolveClosed();
    };
    try {
      await opened.connect(route.newTransport());
      if (closing) throw new Error('the wrapper is ending');
    } catch (error) {
      await opened.close();
      throw error;
    }
    client = opened;
    heardAt = performance.now();
    sessionEnded = false;
  };

  /**
   * Makes sure that there is a session before a call is sent, because a call
   * that meets an ended one may not be sent again.
   */
  const ensureSession = async (): Promise<void> => {
    if (sessions === undefined) return;
    renewal ??= renewSession(sessions).finally(() => (renewal = undefined));
    await renewal;
  };
  const renewSession = async (
    rules: NonNullable<Route['sessions']>,
  ): Promise<void> => {
    if (!sessionEnded) {
      if (client.transport?.sessionId === undefined) return;
      if (performance.now() - heardAt < rules.checkAfterMs) return;
      try {
        await client.ping({ timeout: PROBE_TIMEOUT_MS });
      } catch (error) {
        sessionEnded = rules.hasEnded(error);
        // Any other answer shows that the session is alive.
        if (!sessionEnded && !ProtocolError.isInstance(error)) throw error;
      }
      heardAt = performance.now();
      if (!sessionEnded) return;
    }
    const previous = client;
    await open();
    retired.push(previous);
    // An announcement of a change can be lost with the session.
    void refresh({ silentIfSame: true });
  };
  /** Closes the clients of ended sessions once no call can need them. */
  const closeRetired = async (): Promise<void> => {
    if (inFlight > 0) return;
    const done = retired;
    retired = [];
    await Promise.all(done.map((old) => old.close()));
  };

  const listed = new Map<string, { digest: string; tool: Tool }>();
  let ambiguous = new Set<string>();
  const listTools = async (signal?: AbortSignal): Promise<Tool[]> => {
    signal?.throwIfAborted();
    let used = client;
    const list = async () => {
      // Others may wait for the same renewal, so only this wait ends early.
      const ready = ensureSession();
      await (signal ? Promise.race([ready, aborted(signal)]) : ready);
      used = client;
      return used.listTools(undefined, {
        cacheMode: 'refresh',
        ...(signal && { signal }),
      });
    };
    const { tools } = await list().catch((error: unknown) => {
      if (!sessions?.hasEnded(error)) throw error;
      sessionEnded ||= used === client;
      return list();
    });
    heardAt = performance.now();
    listed.clear();
    const repeated = new Set<string>();
    for (const tool of tools) {
      if (listed.has(tool.name)) repeated.add(tool.name);
      listed.set(tool.name, { digest: digestOf(tool), tool });
    }
    for (const name of repeated) {
      listed.delete(name);
      if (ambiguous.has(name)) continue;
      diagnose(
        `the server lists more than one tool with the name ${quote(name.slice(0, 80))}. In enforce mode it is neither offered nor called while that is so.`,
      );
    }
    ambiguous = repeated;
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
      inFlight++;
      let used: Client | undefined;
      try {
        try {
          await Promise.race([ensureSession(), aborted(request.signal)]);
        } catch {
          // Nothing was sent, whatever the reason is.
          return { seen: ended === 'cancelled' ? ended : 'not-written' };
        }
        used = client;
        // Nothing between here and the write may wait. A renewal of the
        // session can take long, so this has to come after it.
        if (isLate?.()) return { seen: 'too-late' };
        // Not `callTool`: that checks the result against the output schema,
        // and a wrapper must not turn an answer into an error.
        const { _meta, ...result } = await used.request(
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
        heardAt = performance.now();
        return { seen: 'result', result };
      } catch (error) {
        // The server's own answer to a call can come through any route.
        if (ProtocolError.isInstance(error)) return route.observe(error);
        if (sessions?.hasEnded(error)) sessionEnded ||= used === client;
        return ended ? { seen: ended } : route.observe(error);
      } finally {
        inFlight--;
        void closeRetired();
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
      }
    },
    onToolsChanged: undefined,
    async close() {
      closing = true;
      if (sessions && client.transport) await sessions.end(client.transport);
      await Promise.all([...retired, client].map((one) => one.close()));
    },
  };

  async function refresh({ silentIfSame = false } = {}): Promise<void> {
    const digests = () =>
      canonicalJson([...listed].map(([name, { digest }]) => [name, digest]));
    const before = digests();
    try {
      await listTools();
    } catch (error) {
      diagnose(
        `the server's tools could not be listed: ${route.describe(error)}`,
      );
    }
    if (silentIfSame && digests() === before) return;
    upstream.onToolsChanged?.();
  }

  try {
    await open();
  } catch (error) {
    throw notUsable(error);
  }
  try {
    await listTools();
  } catch (error) {
    await upstream.close();
    throw notUsable(error);
  }
  return Object.assign(upstream, {
    server: client!.getServerVersion(),
    instructions: client!.getInstructions(),
  });

  function notUsable(error: unknown): UpstreamError {
    return new UpstreamError(
      `the server could not be ${sessions ? 'reached' : 'started'}: ${route.describe(error)}`,
    );
  }
}

/** Rejects once the signal is aborted. */
function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), {
      once: true,
    });
  });
}

/** What an error from the SDK says about the call. */
export function observe(error: unknown): Observation {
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
