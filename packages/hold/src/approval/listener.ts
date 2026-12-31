import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { type AddressInfo, isIP } from 'node:net';
import { isObject } from '../json.js';
import { type Ledger, LedgerBusy, LedgerFatal } from '../ledger/store.js';
import { isLoopback } from '../loopback.js';
import type { LoadedPolicy } from '../policy/current.js';
import { type Policy, PolicyError } from '../policy/schema.js';
import {
  answerHold,
  type Approver,
  mayAnswer,
  mayAnswerHold,
  objectionTo,
} from './answer.js';
import {
  type OpenHold,
  openHolds,
  shownCall,
  SummaryError,
} from './open-holds.js';
import { approverOf } from './tokens.js';

const MAX_BODY_BYTES = 16 * 1024;
/** What is read of a body that is too large, so that its sender is told so. */
const MAX_DISCARDED_BYTES = 1024 * 1024;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 60_000;
const MAX_ADDRESSES = 1_000;
/** Below what a process may open, so that the policy can still be read. */
const MAX_CONNECTIONS = 500;

export interface ListenerOptions {
  readonly ledger: Ledger;
  /** The active policy. Throws a `PolicyError` when there is none to use. */
  readonly currentPolicy: () => LoadedPolicy;
  /** The `hostname` of a `URL`, so an IPv6 address has its brackets. */
  readonly hostname: string;
  readonly port: number;
  /** Names besides those of this machine that a client may use for it. */
  readonly allowedHosts: readonly string[];
  /** Called when the ledger can no longer be used. */
  readonly stop: (error: Error) => void;
  readonly diagnose: (text: string) => void;
}

interface Reply {
  readonly status: number;
  readonly body: object;
  readonly headers?: Readonly<Record<string, string>>;
}

const problem = (
  status: number,
  error: string,
  headers: Reply['headers'] = {},
): Reply => ({ status, body: { error }, headers });

/** The same for a hold that is not there and for one of somebody else. */
const NOT_YOURS = problem(403, 'there is no such hold for this approver');

const ROUTE =
  /^\/v1\/holds(?:\/(H(?:-[0-9A-HJKMNP-TV-Z]{4}){3})(?:\/(approve|deny))?)?$/;

/**
 * Serves the approval endpoint until `close` is called. Whoever can reach the
 * port may be the agent, so nothing but a token opens anything, and a reply
 * without a token says nothing about holds, approvers or the policy.
 */
export async function listen(
  options: ListenerOptions,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  const { hostname, port, diagnose } = options;
  const failures = new Failures();
  let lastProblem: string | undefined;

  const handle = async (request: IncomingMessage): Promise<Reply> => {
    // Read before any reply, because a sender that is cut off sees no reply.
    const body = await readBody(request);
    if (!isHostAccepted(request.headers.host, options)) {
      return problem(403, 'this Host header is not accepted');
    }
    // A browser adds these by itself, and no page has any business here.
    if ('origin' in request.headers || 'sec-fetch-site' in request.headers) {
      return problem(403, 'requests from a browser are not accepted');
    }
    try {
      const { policy } = options.currentPolicy();
      lastProblem = undefined;
      const [, token = ''] =
        /^Bearer +(\S+)$/i.exec(request.headers.authorization ?? '') ?? [];
      const id = approverOf(policy, token);
      // Only a failure is ever refused for the failures before it. A limit
      // that also held back a right token would let anyone on this machine
      // lock out the approvers, and it protects nothing: nobody guesses 256
      // random bits.
      if (id === undefined) {
        const address = request.socket.remoteAddress ?? '';
        const failed = failures.add(address);
        if (failed === MAX_FAILURES) {
          diagnose(`${failed} failed tokens in a minute from ${address}`);
        }
        return failed > MAX_FAILURES
          ? problem(429, 'too many failed attempts', { 'retry-after': '60' })
          : problem(401, 'a valid token is needed', {
              'www-authenticate': 'Bearer',
            });
      }
      return answer(request, body, policy, id, options);
    } catch (error) {
      if (error instanceof SummaryError) {
        diagnose(error.message);
        return problem(409, 'the stored summary of this hold was changed');
      }
      if (error instanceof LedgerFatal) options.stop(error);
      // Anybody can cause a request, so one cause is reported once.
      const { message } = error as Error;
      if (message !== lastProblem) diagnose(message);
      lastProblem = message;
      return error instanceof PolicyError ||
        error instanceof LedgerBusy ||
        error instanceof LedgerFatal
        ? problem(503, 'not available now')
        : problem(500, 'the request failed');
    }
  };

  const server = createServer(
    {
      headersTimeout: 5_000,
      requestTimeout: 10_000,
      connectionsCheckingInterval: 1_000,
    },
    (request, response) => {
      // Kept, because a request that was cut short has lost its socket.
      const { socket } = request;
      handle(request)
        .then((reply) => send(response, reply))
        // The client went away, or sent far more than any answer takes.
        .catch(() => socket.destroy());
    },
  );
  server.maxConnections = MAX_CONNECTIONS;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, hostname.replace(/^\[|\]$/g, ''), () => {
      server.off('error', reject);
      resolve();
    });
  });
  // A connection that cannot be accepted must not end the endpoint, because
  // then something else could listen in its place.
  server.on('error', ({ message }) => diagnose(message));
  return {
    url: `http://${hostname}:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** Takes one request of a known approver. */
function answer(
  request: IncomingMessage,
  body: string | undefined,
  policy: Policy,
  id: string,
  { ledger, diagnose }: ListenerOptions,
): Reply {
  const approver: Approver = { channel: 'separate-principal', id };
  const [matched, holdId, decision] = ROUTE.exec(request.url ?? '') ?? [];
  if (matched === undefined) return problem(404, 'there is nothing here');
  const allowed = decision === undefined ? 'GET' : 'POST';
  if (request.method !== allowed) {
    return problem(405, `this takes ${allowed}`, { allow: allowed });
  }

  if (holdId === undefined) {
    const holds = openHolds(ledger, Date.now())
      .filter(({ state }) => state === 'pending')
      .filter(({ tool, identity }) =>
        mayAnswer(policy, id, { tool, sub: identity.sub }),
      );
    return { status: 200, body: { holds: holds.map(shown) } };
  }
  if (!mayAnswerHold(ledger, policy, id, holdId)) return NOT_YOURS;

  if (decision === undefined) {
    const now = Date.now();
    const asked = { holdId, decision: 'approve', approver } as const;
    const refused = objectionTo(ledger, policy, asked, now);
    if (refused !== undefined) return problem(409, refused);
    const hold = openHolds(ledger, now).find((each) => each.holdId === holdId);
    if (hold === undefined) return problem(409, 'this hold has ended');
    return {
      status: 200,
      body: { ...shown(hold), ...shownCall(ledger, holdId) },
    };
  }

  const type = request.headers['content-type'] ?? '';
  if (!/^application\/json *(?:;|$)/i.test(type)) {
    return problem(415, 'the body must be application/json');
  }
  if (body === undefined) return problem(413, 'the body is too large');
  const digest = digestIn(body);
  if (digest === false || (decision === 'approve' && digest === undefined)) {
    return problem(
      400,
      'the body must be a JSON object with the "authorizationDigest" of the call that was shown',
    );
  }
  const result = answerHold(
    ledger,
    policy,
    decision === 'approve'
      ? { holdId, decision, approver, authorizationDigest: digest! }
      : { holdId, decision: 'deny', approver, authorizationDigest: digest },
  );
  if ('refused' in result) return problem(409, result.refused);
  diagnose(`${decision} of ${holdId} by ${id}`);
  return {
    status: 200,
    body: { holdId, decision, approver: id, channel: approver.channel },
  };
}

const shown = (hold: OpenHold) => ({
  ...hold,
  openedAt: new Date(hold.openedAt).toISOString(),
  expiresAt: new Date(hold.expiresAt).toISOString(),
});

/** The digest in the body of an answer, and `false` for any other body. */
function digestIn(body: string): string | undefined | false {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return false;
  }
  if (!isObject(value)) return false;
  const { authorizationDigest: digest, ...rest } = value;
  if (Object.keys(rest).length > 0) return false;
  return digest === undefined || typeof digest === 'string' ? digest : false;
}

/**
 * A page can point a name of its own at this address and then talk to it as
 * if it came from here. Its requests still carry that name.
 */
function isHostAccepted(
  host: string | undefined,
  { hostname, allowedHosts }: ListenerOptions,
): boolean {
  if (host === undefined || !/^[\w.:[\]-]+$/.test(host)) return false;
  const address = `http://${host}`;
  if (!URL.canParse(address)) return false;
  const name = new URL(address).hostname;
  return (
    isLoopback(name) ||
    allowedHosts.includes(name) ||
    // An address is not a name, so nobody can have pointed it here.
    (!isLoopback(hostname) && isIP(name.replace(/^\[|\]$/g, '')) !== 0)
  );
}

/** The body, or undefined when it is too large to be an answer. */
async function readBody(request: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_DISCARDED_BYTES) throw new Error('far too much was sent');
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size > MAX_BODY_BYTES ? undefined : Buffer.concat(chunks).toString();
}

function send(response: ServerResponse, { status, body, headers }: Reply) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    connection: 'close',
    ...headers,
  });
  response.end(`${JSON.stringify(body)}\n`);
}

/** Counts failed tokens per address, in windows of a minute. */
class Failures {
  readonly #since = new Map<string, { start: number; count: number }>();

  /** Counts one more, and returns how many there are in this window. */
  add(address: string): number {
    const now = performance.now();
    const known = this.#since.get(address);
    if (known && now - known.start < FAILURE_WINDOW_MS) return ++known.count;
    this.#since.delete(address);
    // The oldest goes first, so that many addresses cannot fill the memory.
    if (this.#since.size >= MAX_ADDRESSES) {
      this.#since.delete(this.#since.keys().next().value!);
    }
    this.#since.set(address, { start: now, count: 1 });
    return 1;
  }
}
