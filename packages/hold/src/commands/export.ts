import { closeSync, openSync, writeFileSync } from 'node:fs';
import { canonicalJson } from '../canonical.js';
import { type Command, parseCommandLine, UsageError } from '../command.js';
import { loadKeys } from '../keys.js';
import {
  commitmentsOf,
  type ExportedPayload,
  type LedgerRecord,
} from '../ledger/format.js';
import { type Ledger, openLedger } from '../ledger/store.js';
import { stateDirectory } from '../state-dir.js';

const CHUNK_CHARACTERS = 64 * 1024;

/** Writes the trail to standard output, one record per line. */
export const exportCommand: Command = async (args, output, env) => {
  const { values, positionals } = parseCommandLine(args, {
    state: { type: 'string' },
    'with-payloads': { type: 'string' },
  });
  if (positionals.length > 0) {
    throw new UsageError(`export takes no argument "${positionals[0]}"`);
  }

  const stateDir = stateDirectory(values.state, env);
  const ledger = openLedger({ stateDir, keys: loadKeys({ stateDir, env }) });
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

/**
 * The payloads that a record commits to, as far as they are still stored. The
 * intent of a held call repeats the arguments of its hold, so they are left
 * out there.
 */
function* payloadsOf(
  ledger: Ledger,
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
