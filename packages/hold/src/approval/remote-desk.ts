import { UsageError } from '../command.js';
import { isObject } from '../json.js';
import { KeyError, readPrivateFile } from '../keys.js';
import { isLoopback } from '../loopback.js';
import type { Answered, Desk } from './desk.js';
import type { OpenHold } from './open-holds.js';
import { terminalSafe } from '../text.js';
import { isToken } from './tokens.js';

/** Longer than the endpoint waits for its ledger. */
const TIMEOUT_MS = 15_000;
const MAX_REPLY_BYTES = 1024 * 1024;

/** The approval endpoint cannot be used. No message holds a token or a URL. */
class EndpointError extends Error {
  override name = 'EndpointError';

  constructor(message: string) {
    // Part of it can be the words of whoever listens there.
    super(terminalSafe(message));
  }
}

/** The approval endpoint, as the approver whose token is in the file. */
export function remoteDesk(address: string, tokenFile: string): Desk {
  const base = endpoint(address);
  const token = readPrivateFile(tokenFile, 'the token file')
    .toString()
    .replace(/\r?\n$/, '');
  if (!isToken(token)) {
    throw new KeyError(
      `${tokenFile} does not hold a token from approver add (content not shown)`,
    );
  }

  /** What the endpoint says to a request, or why it refuses it. */
  const ask = async (
    path: string,
    body?: object,
  ): Promise<Record<string, unknown> | { refused: string }> => {
    let status: number;
    let text = '';
    try {
      const response = await fetch(`${base}/v1/holds${path}`, {
        headers: {
          authorization: `Bearer ${token}`,
          ...(body && { 'content-type': 'application/json' }),
        },
        // The token is for this address, and not for one that it names.
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        ...(body && { method: 'POST', body: JSON.stringify(body) }),
      });
      ({ status } = response);
      const decoder = new TextDecoder();
      for await (const chunk of response.body ?? []) {
        text += decoder.decode(chunk as Uint8Array, { stream: true });
        if (text.length > MAX_REPLY_BYTES) throw new Error('too long');
      }
    } catch (error) {
      const { name, cause } = error as Error;
      const code = (cause as NodeJS.ErrnoException | undefined)?.code;
      throw new EndpointError(
        `the approval endpoint did not answer (${code ?? name})`,
      );
    }
    const reply = parsed(text);
    if (status === 200 && reply) return reply;
    const why = reply?.['error'];
    if ((status === 403 || status === 409) && typeof why === 'string') {
      return { refused: why };
    }
    throw new EndpointError(
      status === 401 || status === 429
        ? 'the approval endpoint does not accept this token'
        : `the approval endpoint answered with status ${status}${typeof why === 'string' ? `: ${why}` : ''}`,
    );
  };

  const answer = async (
    holdId: string,
    decision: 'approve' | 'deny',
    body: object,
  ): Promise<Answered> => {
    const reply = await ask(`/${encodeURIComponent(holdId)}/${decision}`, body);
    if (isRefused(reply)) return reply;
    if (reply['decision'] !== decision) throw unexpected();
    return {
      by: {
        approver: text(reply['approver']),
        channel: text(reply['channel']),
      },
    };
  };
  const list = async (): Promise<OpenHold[]> => {
    const reply = await ask('');
    if (isRefused(reply)) throw new EndpointError(reply.refused);
    if (!Array.isArray(reply['holds'])) throw unexpected();
    return reply['holds'].map(holdIn);
  };

  return {
    list,
    async show(holdId) {
      const reply = await ask(`/${encodeURIComponent(holdId)}`);
      if (isRefused(reply)) return reply;
      // A summary names its hold, so the text for another one stands out.
      if (reply['holdId'] !== holdId) throw unexpected();
      return {
        summary: text(reply['summary']),
        authorizationDigest: text(reply['authorizationDigest']),
      };
    },
    approve: (holdId, { authorizationDigest }) =>
      answer(holdId, 'approve', { authorizationDigest }),
    deny: (holdId) => answer(holdId, 'deny', {}),
    async denyAll(identity) {
      const answers: ({ holdId: string } & Answered)[] = [];
      for (const { holdId, identity: from } of await list()) {
        if (identity !== undefined && from.sub !== identity) continue;
        answers.push({ holdId, ...(await answer(holdId, 'deny', {})) });
      }
      return answers;
    },
    close: () => {},
  };
}

/** @throws UsageError when a token would be readable on the way. */
function endpoint(address: string): string {
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (
    url === undefined ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && isLoopback(url.hostname))
    )
  ) {
    throw new UsageError(
      '--url takes the https address of an approval endpoint, or an http one on this machine',
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new UsageError(
      '--url takes no user, password, query or fragment. The token goes into the file that --token-file names.',
    );
  }
  return url.href.replace(/\/+$/, '');
}

function holdIn(value: unknown): OpenHold {
  if (!isObject(value) || !isObject(value['identity'])) throw unexpected();
  const { iss, sub } = value['identity'];
  return {
    holdId: text(value['holdId']),
    tool: text(value['tool']),
    identity: { iss: text(iss), sub: text(sub) },
    openedAt: time(value['openedAt']),
    expiresAt: time(value['expiresAt']),
    state: value['state'] === 'approved' ? 'approved' : 'pending',
    clientWaiting: value['clientWaiting'] === true,
  };
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw unexpected();
  return value;
}

function time(value: unknown): number {
  const ms = Date.parse(text(value));
  if (Number.isNaN(ms)) throw unexpected();
  return ms;
}

const unexpected = () =>
  new EndpointError('the answer is not one of an approval endpoint');

const isRefused = (
  reply: Record<string, unknown> | { refused: string },
): reply is { refused: string } => typeof reply['refused'] === 'string';

function parsed(json: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(json);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
