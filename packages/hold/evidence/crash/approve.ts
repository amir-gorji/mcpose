import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Ledger } from '../../src/ledger/store.js';
import type { Policy } from '../../src/policy/schema.js';

/** Says yes to a hold, as the approver whom the policy of the harness names. */
export async function approveAsDana(
  dist: string,
  ledger: Ledger,
  policy: Policy,
  holdId: string,
  now: () => number = Date.now,
): Promise<void> {
  const { answerHold } = (await import(
    pathToFileURL(join(dist, 'approval/answer.js')).href
  )) as typeof import('../../src/approval/answer.js');
  const hold = ledger.get(
    'SELECT authorization_digest FROM holds WHERE hold_id = ?',
    holdId,
  );
  const answered = answerHold(
    ledger,
    policy,
    {
      holdId,
      decision: 'approve',
      approver: { channel: 'separate-principal', id: 'dana' },
      authorizationDigest: hold?.['authorization_digest'] as string,
    },
    now,
  );
  if ('refused' in answered) throw new Error(answered.refused);
}
