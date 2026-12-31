import {
  type JSONRPCMessage,
  ProtocolError,
  SdkError,
  SdkHttpError,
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

/** Marks the end of a response that did not hold the answer. */
const LOST = Object.freeze({});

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
    newTransport: () =>
      guarded(
        new StreamableHTTPClientTransport(url, {
          // A redirect comes back as an error, so the headers go nowhere else.
          requestInit: { headers, redirect: 'manual' },
        }),
        secrets,
      ),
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
 * The same transport, except for two things. A message that arrives holds no
 * secret, and a request whose response ends without an answer fails at once
 * instead of waiting for its timeout.
 */
function guarded(
  transport: StreamableHTTPClientTransport,
  secrets: string[],
): Transport {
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
      return send(message, options);
    }
    const { id } = message;
    waiting.add(id);
    return send(message, {
      ...options,
      onRequestStreamEnd() {
        options?.onRequestStreamEnd?.();
        if (!waiting.has(id)) return;
        receive?.({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: 'No answer came.', data: LOST },
        });
      },
    });
  };
  return transport;
}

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
