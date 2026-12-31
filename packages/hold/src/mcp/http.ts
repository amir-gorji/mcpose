import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type JSONRPCMessage,
  ProtocolError,
  SdkError,
  SdkHttpError,
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
  StreamableHTTPClientTransport,
  type Transport,
} from '@modelcontextprotocol/client';
import { observe, type Route } from './upstream.js';

/** Short values are left alone: their text turns up by chance. */
const MIN_SECRET_LENGTH = 8;
const REMOVED = '[credential removed]';

/** Well below the time after which servers end an idle session. */
const CHECK_SESSION_AFTER_MS = 5_000;
const END_SESSION_TIMEOUT_MS = 2_000;

/** One message may have as many bytes as over stdio, where the SDK counts. */
const MAX_MESSAGE_BYTES = STDIO_DEFAULT_MAX_BUFFER_SIZE;

/** Marks the end of a response that did not hold the answer. */
const LOST = Object.freeze({});

class TooLarge extends Error {
  override name = 'TooLarge';
}

export interface HttpServer {
  readonly url: URL;
  /** Sent with every request to this URL, and nowhere else. Secret. */
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * Reaches a server over streamable HTTP. The values of the headers do not come
 * back through it: they are removed from what the server says, and no error of
 * the server or of the SDK is repeated in its own words.
 */
export function httpRoute(
  { url, headers }: HttpServer,
  checkAfterMs = CHECK_SESSION_AFTER_MS,
): Route {
  const secrets = secretsIn(Object.values(headers));
  return {
    newTransport: () => guardedTransport({ url, headers }, secrets),
    observe(error) {
      if (ProtocolError.isInstance(error)) {
        return error.data === LOST ? { seen: 'disconnect' } : observe(error);
      }
      const code = networkCode(error);
      if (code === undefined) return observe(error);
      return { seen: NOT_CONNECTED.has(code) ? 'not-written' : 'disconnect' };
    },
    describe,
    sessions: {
      checkAfterMs,
      hasEnded: (error) =>
        SdkHttpError.isInstance(error) && error.status === 404,
      async end(transport) {
        // A courtesy to the server, so nobody waits long or hears of it.
        await Promise.race([
          (transport as StreamableHTTPClientTransport)
            .terminateSession()
            .catch(() => {}),
          new Promise((resolve) =>
            setTimeout(resolve, END_SESSION_TIMEOUT_MS).unref(),
          ),
        ]);
      },
    },
  };
}

/** The values, and their parts, because `Bearer <token>` can lose its first. */
function secretsIn(values: string[]): string[] {
  return [...new Set(values.flatMap((value) => [value, ...value.split(' ')]))]
    .filter((text) => text.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
}

/**
 * The transport of the SDK, except for three things. A message that arrives
 * holds no secret, a request whose response ends without an answer fails at
 * once instead of waiting for its timeout, and so does one whose answer is
 * too large.
 */
function guardedTransport(
  { url, headers }: HttpServer,
  secrets: string[],
): Transport {
  /**
   * Gives up the request that a response belongs to. The SDK does not say
   * which one that is, and it can open a second response for a request.
   */
  const current = new AsyncLocalStorage<(() => void) | undefined>();
  const transport = new StreamableHTTPClientTransport(url, {
    // A redirect comes back as an error, so the headers go nowhere else.
    requestInit: { headers, redirect: 'manual' },
    async fetch(input, init) {
      const giveUp = current.getStore();
      // Any other response is read as a whole, whatever type it has.
      const mayStream = giveUp !== undefined || init?.method === 'GET';
      return limited(await fetch(input, init), mayStream, (error) => {
        transport.onerror?.(error);
        giveUp?.();
      });
    },
  });
  const waiting = new Set<unknown>();
  let receive: Transport['onmessage'];
  Object.defineProperty(transport, 'onmessage', {
    get: () => receive,
    set(handler: Transport['onmessage']) {
      receive =
        handler &&
        ((message, extra) => {
          if (!('method' in message)) waiting.delete(message.id);
          handler(removeSecrets(message, secrets), extra);
        });
    },
  });

  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    if (!('method' in message && 'id' in message)) {
      return current.run(undefined, () => send(message, options));
    }
    const { id } = message;
    waiting.add(id);
    const lose = () => {
      if (!waiting.has(id)) return;
      receive?.({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: 'No answer came.', data: LOST },
      });
    };
    // Aborted so that the SDK does not ask for the same answer again.
    const given = new AbortController();
    const signals = [given.signal, options?.requestSignal];
    const giveUp = () => {
      lose();
      given.abort();
    };
    return current.run(giveUp, () =>
      send(message, {
        ...options,
        requestSignal: AbortSignal.any(signals.filter((one) => !!one)),
        onRequestStreamEnd() {
          options?.onRequestStreamEnd?.();
          lose();
        },
      }),
    );
  };
  return transport;
}

/**
 * The same response, which breaks off when a message in it is too large. Each
 * event of a stream is a message of its own, and any other body is one.
 */
function limited(
  response: Response,
  mayStream: boolean,
  onTooLarge: (error: Error) => void,
): Response {
  const { body, headers, status, statusText } = response;
  if (body === null) return response;
  const [type = ''] = (headers.get('content-type') ?? '').split(';');
  const isStream =
    mayStream &&
    status === 200 &&
    type.trim().toLowerCase() === 'text/event-stream';

  let size = 0;
  let lineLength = 0;
  let previous = 0;
  const count = (byte: number) => {
    size++;
    const isBreak = byte === LF || byte === CR;
    // A line break can be both of them, and then the second adds no line.
    if (isBreak && !(byte === LF && previous === CR)) {
      // An empty line ends an event.
      if (lineLength === 0) size = 0;
      lineLength = 0;
    } else if (!isBreak) {
      lineLength++;
    }
    previous = byte;
  };
  const counted = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (!isStream) size += chunk.length;
      for (let i = 0; isStream && i < chunk.length; i++) {
        count(chunk[i]!);
        if (size > MAX_MESSAGE_BYTES) break;
      }
      if (size <= MAX_MESSAGE_BYTES) return controller.enqueue(chunk);
      const error = new TooLarge();
      onTooLarge(error);
      controller.error(error);
    },
  });
  return new Response(body.pipeThrough(counted), {
    status,
    statusText,
    headers,
  });
}

const LF = 10;
const CR = 13;

/**
 * Replaces the secrets in every string of a message, keys included. It changes
 * the message in place, and it does not recurse, because the server decides
 * how deep the message is.
 */
function removeSecrets(
  message: JSONRPCMessage,
  secrets: string[],
): JSONRPCMessage {
  if (secrets.length === 0) return message;
  const clean = (text: string) =>
    secrets.reduce((rest, secret) => rest.replaceAll(secret, REMOVED), text);
  const open: object[] = [message];
  for (let at = open.pop(); at !== undefined; at = open.pop()) {
    if (at === LOST) continue;
    const record = at as Record<string, unknown>;
    for (const [key, value] of Object.entries(record)) {
      const name = Array.isArray(at) ? key : clean(key);
      if (name !== key) delete record[key];
      if (typeof value === 'object' && value !== null) open.push(value);
      const cleaned = typeof value === 'string' ? clean(value) : value;
      if (name !== key || cleaned !== value) {
        Object.defineProperty(record, name, {
          value: cleaned,
          configurable: true,
          enumerable: true,
          writable: true,
        });
      }
    }
  }
  return message;
}

/** Codes for a connection that was never there, so nothing was sent on it. */
const NOT_CONNECTED = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** The code of an error of `fetch`, or a general one when it names none. */
function networkCode(error: unknown): string | undefined {
  if (!(error instanceof TypeError)) return undefined;
  const { cause } = error as { cause?: { code?: unknown } };
  return typeof cause?.code === 'string' ? cause.code : 'network error';
}

/**
 * An error without the words of the server or of a parser, which can repeat
 * the request or a part of it.
 */
function describe(error: unknown): string {
  if (error instanceof TooLarge) {
    return `it sent an answer of more than ${MAX_MESSAGE_BYTES / 1024 ** 2} MiB, which is not read`;
  }
  if (SdkHttpError.isInstance(error)) {
    const { status } = error;
    const hint =
      status === 401 || status === 403
        ? ', so check the header that holds the credential'
        : status >= 300 && status < 400
          ? ', and a redirect is not followed'
          : '';
    return `it answered with HTTP status ${status}${hint}`;
  }
  if (ProtocolError.isInstance(error)) {
    return error.data === LOST
      ? 'the connection closed before the answer'
      : `it answered with the JSON-RPC error ${error.code}`;
  }
  const { cause } = error as Error;
  const code = networkCode(error) ?? networkCode(cause);
  if (code !== undefined) return `no connection (${code})`;
  if (SdkError.isInstance(error)) return error.code;
  const { name } = error as Error;
  // The SDK reports a broken event stream with nothing but words.
  return name === 'Error' ? 'the connection was interrupted' : name;
}
