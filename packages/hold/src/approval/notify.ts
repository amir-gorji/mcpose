import { lookup } from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import type { RecordInput } from '../ledger/format.js';
import type { Ledger } from '../ledger/store.js';
import type { LoadedPolicy } from '../policy/current.js';
import { shownCall } from './open-holds.js';

type HoldRecord = Extract<RecordInput, { kind: 'hold' }>;

const TIMEOUT_MS = 5_000;
/** A webhook that hangs must not collect connections without end. */
const MAX_IN_FLIGHT = 20;

/**
 * The same ledger, which also tells the webhook of the policy about each hold
 * that opens. It does so after the commit and waits for nothing, so whatever
 * the webhook does, the hold and the call are as they would be without it.
 */
export function announcingHolds(
  ledger: Ledger,
  options: {
    /** The active policy. Throws when there is none to use. */
    readonly currentPolicy: () => LoadedPolicy;
    readonly diagnose: (text: string) => void;
  },
): Ledger {
  let inFlight = 0;

  const announce = async (hold: HoldRecord): Promise<void> => {
    const { policy, digest } = options.currentPolicy();
    const { webhook, includeSummary = false } = policy.notify ?? {};
    // Under another policy the hold has ended already.
    if (webhook === undefined || digest !== hold.policyDigest) return;
    if (inFlight >= MAX_IN_FLIGHT) throw new Error('too many are under way');
    const { holdId, tool, identity, expiresAt } = hold;
    const body = JSON.stringify({
      holdId,
      tool,
      identity,
      expiresAt,
      ...(includeSummary && { summary: shownCall(ledger, holdId).summary }),
    });
    inFlight++;
    try {
      await post(new URL(webhook), body);
    } finally {
      inFlight--;
    }
  };

  return {
    id: ledger.id,
    get: (sql, ...params) => ledger.get(sql, ...params),
    all: (sql, ...params) => ledger.all(sql, ...params),
    read: (fromSeq) => ledger.read(fromSeq),
    close: () => ledger.close(),
    transaction(fn) {
      const opened: HoldRecord[] = [];
      const result = ledger.transaction((tx) =>
        fn({
          ...tx,
          append(input) {
            const appended = tx.append(input);
            if (input.kind === 'hold') opened.push(input);
            return appended;
          },
        }),
      );
      for (const hold of opened) {
        // In a later turn, so that the caller goes on first.
        setImmediate(() => {
          announce(hold).catch((error: unknown) =>
            options.diagnose(
              `the webhook was not told about ${hold.holdId}: ${reasonOf(error)}`,
            ),
          );
        });
      }
      return result;
    },
  };
}

/** Never the message of a system error, which can name the secret address. */
function reasonOf(error: unknown): string {
  const { name, code, message } = error as NodeJS.ErrnoException;
  if (name === 'TimeoutError' || name === 'AbortError') return 'no answer';
  return code ?? message;
}

/** Sends one request. A redirect is an answer like any other, and a failure. */
function post(url: URL, body: string): Promise<void> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  // An address in the URL is never looked up, so it is checked here.
  if (isIP(hostname) !== 0 && isForbidden(hostname)) return forbidden();
  const { request } = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    request(
      url,
      {
        method: 'POST',
        // A connection of its own, which ends with the request.
        agent: false,
        lookup: checkedLookup,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'user-agent': 'mcpose-hold',
        },
      },
      (response) => {
        response.destroy();
        const status = response.statusCode ?? 0;
        if (status >= 200 && status < 300) resolve();
        else reject(new Error(`it answered with status ${status}`));
      },
    )
      .on('error', reject)
      .end(body);
  });
}

const NOT_ALLOWED = 'its address is one for link-local or metadata services';
const forbidden = () => Promise.reject(new Error(NOT_ALLOWED));

/** Checks the addresses that are used, so a second lookup cannot differ. */
const checkedLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, options, (error, address, family) => {
    const found: { address: string }[] = Array.isArray(address)
      ? address
      : [{ address }];
    if (!error && found.some((each) => isForbidden(each.address))) {
      callback(new Error(NOT_ALLOWED), address, family);
    } else {
      callback(error, address, family);
    }
  });
};

/** Link-local addresses, and where clouds hand out credentials. */
const FORBIDDEN = new BlockList();
for (const [address, prefix] of [
  ['169.254.0.0', 16],
  ['100.100.100.200', 32],
  ['168.63.129.16', 32],
  ['192.0.0.192', 32],
] as const) {
  FORBIDDEN.addSubnet(address, prefix, 'ipv4');
  // The same address as IPv6 writes it, mapped or translated.
  FORBIDDEN.addSubnet(`::ffff:${address}`, 96 + prefix, 'ipv6');
  FORBIDDEN.addSubnet(`64:ff9b::${address}`, 96 + prefix, 'ipv6');
}
FORBIDDEN.addSubnet('fe80::', 10, 'ipv6');
FORBIDDEN.addSubnet('fd00:ec2::', 32, 'ipv6');
FORBIDDEN.addAddress('fd20:ce::254', 'ipv6');

export function isForbidden(address: string): boolean {
  const plain = address.replace(/%.*$/, '');
  return FORBIDDEN.check(plain, isIP(plain) === 6 ? 'ipv6' : 'ipv4');
}
