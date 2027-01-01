import { closeSync, openSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJson } from '../canonical.js';
import { type Command, parseCommandLine, UsageError } from '../command.js';
import { loadKeys } from '../keys.js';
import {
  commitmentsOf,
  type ExportedPayload,
  type LedgerRecord,
} from '../ledger/format.js';
import { recordsIn, verifiedPart } from '../ledger/archive.js';
import { publicKeysIn } from '../ledger/rotate.js';
import {
  LedgerError,
  type LedgerQueries,
  openLedger,
} from '../ledger/store.js';
import { stateDirectory } from '../state-dir.js';

const CHUNK_CHARACTERS = 64 * 1024;

/** Writes the trail to standard output, one record per line. */
export const exportCommand: Command = async (args, output, env) => {
  const { values, positionals } = parseCommandLine(args, {
    state: { type: 'string' },
    'with-payloads': { type: 'string' },
    ledger: { type: 'string' },
  });
  if (positionals.length > 0) {
    throw new UsageError(`export takes no argument "${positionals[0]}"`);
  }

  const stateDir = stateDirectory(values.state, env);
  const ledger =
    values.ledger === undefined
      ? openLedger({ stateDir, keys: loadKeys({ stateDir, env }) })
      : await openReplaced(values.ledger, {
          stateDir,
          env,
          diagnose: (text) => void output.stderr(`mcpose-hold: ${text}\n`),
        });
  let payloads: number | undefined;
  try {
    if (values['with-payloads'] !== undefined) {
      // Private and never overwritten: it holds arguments, results and keys.
      payloads = openSync(values['with-payloads'], 'wx', 0o600);
    }
    let chunk = '';
    for (const record of ledger.read()) {
      chunk += `${canonicalJson(record)}\n`;
      if (chunk.length >= CHUNK_CHARACTERS) {
        await output.stdout(chunk);
        chunk = '';
      }
      if (payloads === undefined) continue;
      for (const payload of payloadsOf(ledger, record)) {
        writeFileSync(payloads, `${canonicalJson(payload)}\n`);
      }
    }
    await output.stdout(chunk);
  } finally {
    if (payloads !== undefined) closeSync(payloads);
    ledger.close();
  }
  return 0;
};

type Source = Pick<LedgerQueries, 'get'> & {
  read(): Iterable<LedgerRecord>;
  close(): void;
};

/**
 * A ledger that `ledger rotate` has replaced, as far as it verifies. That is
 * the part that the next ledger links to. The file is not changed.
 */
async function openReplaced(
  path: string,
  {
    stateDir,
    env,
    diagnose,
  }: {
    stateDir: string;
    env: NodeJS.ProcessEnv;
    diagnose: (text: string) => void;
  },
): Promise<Source> {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch (error) {
    throw new LedgerError(`cannot open ${path}`, { cause: error });
  }
  for (const publicKey of publicKeysIn(stateDir, env)) {
    const part = await verifiedPart(recordsIn(db), publicKey);
    if (part === undefined) continue;
    const { seq, isAll } = part;
    if (!isAll) {
      diagnose(
        `${path} does not verify after seq ${seq}, so the export ends there`,
      );
    }
    return {
      get: (sql, ...params) => db.prepare(sql).get(...params),
      *read() {
        for (const record of recordsIn(db)) {
          if (record === null || record.seq > seq) return;
          yield record;
        }
      },
      close: () => db.close(),
    };
  }
  db.close();
  throw new LedgerError(
    `nothing in ${path} verifies with a public key in ${stateDir}`,
  );
}

/**
 * The payloads that a record commits to, as far as they are still stored. The
 * intent of a held call repeats the arguments of its hold, so they are left
 * out there.
 */
function* payloadsOf(
  ledger: Pick<LedgerQueries, 'get'>,
  { body }: LedgerRecord,
): Generator<ExportedPayload> {
  const { kind, actionId, holdId } = body;
  if (typeof actionId !== 'string') return;
  if (
    kind === 'intent' &&
    typeof holdId === 'string' &&
    ledger.get(
      'SELECT 1 FROM holds WHERE hold_id = ? AND action_id = ?',
      holdId,
      actionId,
    )
  ) {
    return;
  }
  const row = ledger.get(
    'SELECT key FROM action_keys WHERE action_id = ?',
    actionId,
  );
  const key = row && Buffer.from(row['key'] as Uint8Array).toString('hex');
  for (const { part } of commitmentsOf(body)) {
    const stored = ledger.get(
      'SELECT body FROM payloads WHERE action_id = ? AND part = ?',
      actionId,
      part,
    );
    if (stored === undefined) continue;
    const value: unknown = JSON.parse(stored['body'] as string);
    yield { actionId, part, value, ...(key !== undefined && { key }) };
  }
}
