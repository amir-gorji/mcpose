import { hexEqual } from '../digest.js';
import type { Ledger } from '../ledger/store.js';
import { summaryCommitment } from './summary.js';

/** A hold that has not ended, as a person sees it in a list. */
export interface OpenHold {
  readonly holdId: string;
  readonly tool: string;
  readonly identity: { readonly iss: string; readonly sub: string };
  /** Milliseconds since the epoch, like `expiresAt`. */
  readonly openedAt: number;
  readonly expiresAt: number;
  readonly state: 'pending' | 'approved';
  /** Whether a client waits for the answer, as far as the ledger knows. */
  readonly clientWaiting: boolean;
}

/** What an approver reads, and the digest that names it in the answer. */
export interface ShownCall {
  readonly summary: string;
  readonly authorizationDigest: string;
}

/** The summary of a hold is not the one that was recorded. */
export class SummaryError extends Error {
  override name = 'SummaryError';
}

/** The holds that wait for an answer, or for the call that they allow. */
export function openHolds(
  ledger: Pick<Ledger, 'all'>,
  now: number,
): OpenHold[] {
  return ledger
    .all(
      `SELECT h.hold_id, h.state, h.opened_at, h.expires_at, h.waiting_until,
              a.tool, a.iss, a.sub
         FROM holds h JOIN actions a ON a.action_id = h.action_id
        WHERE h.state IN ('pending', 'approved') AND h.expires_at > ?
        ORDER BY h.opened_at, h.hold_id`,
      now,
    )
    .map((row) => ({
      holdId: row['hold_id'] as string,
      tool: row['tool'] as string,
      identity: { iss: row['iss'] as string, sub: row['sub'] as string },
      openedAt: row['opened_at'] as number,
      expiresAt: row['expires_at'] as number,
      state: row['state'] as OpenHold['state'],
      clientWaiting:
        row['state'] === 'pending' &&
        ((row['waiting_until'] as number | null) ?? 0) > now,
    }));
}

/**
 * The stored summary of a hold, after it was compared with the commitment in
 * the record of the hold. A summary that somebody changed is never shown.
 *
 * @throws SummaryError when the two do not belong together.
 */
export function shownCall(
  ledger: Pick<Ledger, 'get'>,
  holdId: string,
): ShownCall {
  const row = ledger.get(
    `SELECT h.authorization_digest, k.key, p.body
       FROM holds h
       LEFT JOIN action_keys k ON k.action_id = h.action_id
       LEFT JOIN payloads p ON p.action_id = h.action_id AND p.part = 'summary'
      WHERE h.hold_id = ?`,
    holdId,
  );
  // From the newest on, because an open hold is a recent one.
  const record = ledger.get(
    `SELECT body FROM records
      WHERE json_extract(body, '$.kind') = 'hold'
        AND json_extract(body, '$.holdId') = ?
      ORDER BY seq DESC LIMIT 1`,
    holdId,
  );
  if (row?.['key'] && row['body'] && record) {
    const { authorizationDigest, summaryCommitment: recorded } = JSON.parse(
      record['body'] as string,
    ) as { authorizationDigest: string; summaryCommitment: string };
    const summary = parsed(row['body'] as string);
    if (
      typeof summary === 'string' &&
      hexEqual(row['authorization_digest'] as string, authorizationDigest) &&
      hexEqual(recorded, summaryCommitment(row['key'] as Uint8Array, summary))
    ) {
      return { summary, authorizationDigest };
    }
  }
  throw new SummaryError(
    `the stored summary of ${holdId} is not the one that was recorded, so it is not shown and cannot be approved. Somebody changed the ledger.`,
  );
}

function parsed(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}
