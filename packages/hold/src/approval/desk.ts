import { loadKeys } from '../keys.js';
import { openLedger } from '../ledger/store.js';
import { operator } from '../operator.js';
import { loadPolicy } from '../policy/load.js';
import {
  answerHold,
  denyAllHolds,
  objectionTo,
  SAME_USER_REFUSED,
} from './answer.js';
import {
  openHolds,
  type OpenHold,
  shownCall,
  type ShownCall,
} from './open-holds.js';

/** Where the commands of an approver list and answer holds. */
export interface Desk {
  list(): OpenHold[];
  /** What to read before a yes, or why there is no yes to give. */
  show(holdId: string): ShownCall | { readonly refused: string };
  approve(holdId: string, shown: ShownCall): Answered;
  deny(holdId: string): Answered;
  /** Denies every pending hold, or those of one identity. */
  denyAll(identity?: string): { readonly by: By; readonly holdIds: string[] };
  close(): void;
}

/** Who answered, in the words of the trail. */
interface By {
  readonly approver: string;
  readonly channel: 'separate-principal' | 'same-user';
}

type Answered = { readonly by: By } | { readonly refused: string };

/** The ledger of this machine, which any process of this user can write. */
export function localDesk(stateDir: string, env: NodeJS.ProcessEnv): Desk {
  const ledger = openLedger({ stateDir, keys: loadKeys({ stateDir, env }) });
  const who = operator();
  const by: By = { approver: who, channel: 'same-user' };
  const approver = {
    channel: 'same-user',
    user: who.slice('os:'.length),
  } as const;
  const answered = (result: ReturnType<typeof answerHold>): Answered =>
    'refused' in result ? { refused: explained(result.refused) } : { by };

  return {
    list: () => openHolds(ledger, Date.now()),
    show(holdId) {
      const answer = { holdId, decision: 'approve', approver } as const;
      const refused = objectionTo(
        ledger,
        loadPolicy(stateDir),
        answer,
        Date.now(),
      );
      return refused === undefined
        ? shownCall(ledger, holdId)
        : { refused: explained(refused) };
    },
    approve: (holdId, { authorizationDigest }) =>
      answered(
        answerHold(ledger, loadPolicy(stateDir), {
          holdId,
          decision: 'approve',
          approver,
          authorizationDigest,
        }),
      ),
    deny: (holdId) =>
      answered(
        answerHold(ledger, loadPolicy(stateDir), {
          holdId,
          decision: 'deny',
          approver,
        }),
      ),
    denyAll: (identity) => ({
      by,
      holdIds: denyAllHolds(ledger, loadPolicy(stateDir), {
        approver,
        identity,
      }),
    }),
    close: () => ledger.close(),
  };
}

function explained(refused: string): string {
  if (refused !== SAME_USER_REFUSED) return refused;
  return `${refused}.
Any process of this user can run this command, and that can include the agent.
A tool that changes something therefore needs an approver with a token, over
the approval endpoint, which this version does not have yet.
To accept that the agent may approve its own calls, set "sameUser" under
"approval" in policy.json to "allow-agent-may-approve-itself", and activate it`;
}
