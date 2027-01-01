import type { KeyObject } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { syncDirectory } from '../directory.js';
import {
  createKeys,
  hasKeysFromElsewhere,
  KeyError,
  type Keys,
  loadKeys,
  loadPublicKey,
  publicKeyFingerprint,
  verifySeal,
} from '../keys.js';
import { readLines } from '../lines.js';
import { ACTIVE } from '../policy/activate.js';
import {
  type OpenCall,
  openCalls,
  recordsIn,
  verifiedPart,
  type VerifiedPart,
} from './archive.js';
import { type Checkpoint, readCheckpoint, sealPreimage } from './format.js';
import { SCHEMA_VERSION } from './schema.js';
import {
  createLedger,
  LedgerBusy,
  LedgerError,
  lockName,
  primaryCode,
} from './store.js';

const BUSY_TIMEOUT_MS = 5_000;
const MAX_CHECKPOINT_BYTES = 64 * 1024;

export interface RotateOptions {
  readonly stateDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly operator: `os:${string}`;
  readonly reason: string;
  readonly resetLimits: boolean;
  readonly newKeys: boolean;
}

export interface Rotated {
  /** The id of the new ledger. */
  readonly ledger: string;
  /** What its first record links to. */
  readonly previous: { ledger: string; seq: number };
  /** Whether the whole old ledger verified. */
  readonly complete: boolean;
  /** The calls with an unknown outcome that came along. */
  readonly carried: readonly OpenCall[];
  /** Whether the active policy of the old ledger is active in the new one. */
  readonly policyKept: boolean;
  /** Where the old files are now. */
  readonly kept: readonly string[];
}

/**
 * Puts a new ledger in the place of the one in the state directory, which may
 * be damaged. Its first record links to the last sealed record that verifies,
 * and the old files stay beside it under other names.
 *
 * The new ledger is made whole in a directory of its own first, and one rename
 * puts it in place. Until then the old one is there, and nobody else can use
 * it. A crash at any point leaves a state from which the same command goes on.
 *
 * @throws LedgerBusy when another process has the ledger open. Two files must
 * not be written under one name, and that process would not know of the new one.
 * @throws LedgerError when there is nothing to link to.
 */
export async function rotateLedger(options: RotateOptions): Promise<Rotated> {
  const { stateDir, env, operator, reason, resetLimits } = options;
  if (options.newKeys && hasKeysFromElsewhere(env)) {
    throw new KeyError(
      `the environment names key files, and new keys are made only in the state directory. Put the public half of the old signing key into ${stateDir} under a name that ends in .pub, replace the files that the environment names, and rotate without --new-keys`,
    );
  }
  const staging = mkdtempSync(join(stateDir, '.rotate-'));
  let old: OldLedger | undefined;
  let name: DatabaseSync | undefined;
  try {
    name = lockAlone(stateDir);
    old = OldLedger.open(stateDir, staging);
    const now = Date.now();
    const { publicKey, head, complete } = await headOf(old, stateDir, env);
    const carried = openCalls(old.db, recordsIn(old.db, head.lastKnown), {
      ledger: head.ledger,
      verifiedSeq: head.verifiedSeq,
      publicKey,
      now,
    });

    if (options.newKeys) createKeys(staging);
    const keys = loadKeys({
      stateDir: options.newKeys ? staging : stateDir,
      env,
    });
    const { ledger, seq, h, policyDigest } = head;
    const id = fill(staging, keys, {
      previous: {
        ledger,
        seq,
        h,
        operator,
        reason,
        limits: resetLimits ? 'reset' : 'exhausted',
        complete,
        carried: carried.length,
        repeats: 'ask',
      },
      carried,
      // A policy that is only known in part could be an older, wider one.
      policyDigest: complete ? policyDigest : undefined,
    });

    const suffix = new Date(now).toISOString().replace(/[-:.]/g, '');
    const kept = swap(stateDir, staging, suffix, options.newKeys);
    old.replaced();
    syncDirectory(stateDir);
    return {
      ledger: id,
      previous: { ledger, seq },
      complete,
      carried,
      policyKept: complete && policyDigest !== undefined,
      kept,
    };
  } finally {
    old?.close();
    name?.close();
    try {
      rmSync(staging, { recursive: true, force: true });
    } catch {
      // What is left there was never used. The result of the rotation stands.
    }
  }
}

/** The old file, which no other process can use while this is open. */
class OldLedger {
  /** The file itself, or a copy when it cannot be locked. */
  readonly db: DatabaseSync;
  readonly #locked: boolean;
  #isReplaced = false;

  private constructor(db: DatabaseSync, locked: boolean) {
    this.db = db;
    this.#locked = locked;
  }

  static open(stateDir: string, staging: string): OldLedger {
    const path = join(stateDir, 'ledger.db');
    // SQLite would create the file.
    if (existsSync(path)) {
      const db = new DatabaseSync(path);
      try {
        if (lock(db)) return new OldLedger(db, true);
      } catch (error) {
        db.close();
        throw error;
      }
      db.close();
    }

    // Every process that has the ledger open keeps this file, and a crash can
    // leave it too. Without a readable database nothing tells the two apart.
    if (existsSync(`${path}-shm`)) {
      throw new LedgerBusy(
        `${path} cannot be read, and ${path}-shm says that a process may still use it. Stop every wrapper and approvals serve. When none is left, delete ${path}-shm, which holds no records, and try again. Nothing was changed`,
      );
    }
    // SQLite deletes the log of a database by its name when it closes it, and
    // by then that can be the log of the new ledger. So it gets a copy.
    const copy = join(staging, 'damaged.db');
    for (const end of ['', '-wal']) {
      if (existsSync(path + end)) copyFileSync(path + end, copy + end);
    }
    return new OldLedger(new DatabaseSync(copy), false);
  }

  replaced(): void {
    this.#isReplaced = true;
  }

  close(): void {
    if (this.#locked) {
      this.db.exec('ROLLBACK');
      // Nothing took its place, so it has to be usable as before.
      if (!this.#isReplaced) this.db.exec('PRAGMA journal_mode = WAL');
    }
    this.db.close();
  }
}

function lockAlone(stateDir: string): DatabaseSync {
  try {
    return lockName(stateDir, 'alone');
  } catch (error) {
    if (primaryCode(error) !== SQLITE_BUSY) throw error;
    throw new LedgerBusy(
      'another process is opening or replacing the ledger. Try again. Nothing was changed',
      { cause: error },
    );
  }
}

/**
 * Ends the write-ahead log, which SQLite allows only to the last process that
 * has the file open, and locks the file. So nobody uses the old ledger, and
 * one file is the whole of it.
 *
 * @returns false when the file is too damaged for that.
 */
function lock(db: DatabaseSync): boolean {
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const version = db.prepare('PRAGMA user_version').get()?.['user_version'];
    if (version !== 0 && version !== SCHEMA_VERSION) {
      throw new LedgerError(
        'the old ledger was written by another version of this package',
      );
    }
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('BEGIN EXCLUSIVE');
    return true;
  } catch (error) {
    switch (primaryCode(error)) {
      case SQLITE_BUSY:
        throw new LedgerBusy(
          'another process has the ledger open, and it would go on with the old one. Stop every wrapper and approvals serve, and try again. Nothing was changed',
          { cause: error },
        );
      case SQLITE_CORRUPT:
      case SQLITE_NOTADB:
        return false;
      default:
        throw error instanceof LedgerError
          ? error
          : new LedgerError('the old ledger cannot be locked', {
              cause: error,
            });
    }
  }
}

const SQLITE_BUSY = 5;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

interface OldHead extends Omit<VerifiedPart, 'isAll'> {
  /** Up to where the records of the old ledger verify, or -1. */
  readonly verifiedSeq: number;
  /** The newest record that its own checkpoint file names, or -1. */
  readonly lastKnown: number;
}

/** What the new ledger links to, and the key that vouches for it. */
async function headOf(
  old: OldLedger,
  stateDir: string,
  env: NodeJS.ProcessEnv,
): Promise<{ publicKey: KeyObject; head: OldHead; complete: boolean }> {
  const publicKeys = publicKeysIn(stateDir, env);
  for (const publicKey of publicKeys) {
    const part = await verifiedPart(recordsIn(old.db), publicKey);
    if (part === undefined) continue;
    const { isAll, ...head } = part;
    const newest = await newestCheckpoint(stateDir, publicKey, part.ledger);
    // The file beside the ledger proves nothing against somebody who changes
    // both. It still shows that an older copy was put back.
    const isNewest =
      newest === undefined ||
      newest.seq < part.seq ||
      (newest.seq === part.seq && newest.h === part.h);
    const lastKnown = newest?.seq ?? -1;
    return {
      publicKey,
      head: { ...head, verifiedSeq: part.seq, lastKnown },
      complete: isAll && isNewest,
    };
  }
  // Only after every key, because a rotation that was cut short can have left
  // the checkpoint of a ledger that never took its place.
  for (const publicKey of publicKeys) {
    const newest = await newestCheckpoint(stateDir, publicKey);
    if (newest === undefined) continue;
    const { ledger, seq, h } = newest;
    const unknown = { policyDigest: undefined, verifiedSeq: -1 };
    return {
      publicKey,
      head: { ledger, seq, h, lastKnown: seq, ...unknown },
      complete: false,
    };
  }
  throw new LedgerError(
    `nothing of the old ledger in ${stateDir} verifies, neither its records nor its checkpoints, so a new one has nothing to link to. When it was started with another signing key, put the public half of that key there under a name that ends in .pub, and try again`,
  );
}

/**
 * Every public key in the state directory, the one in use first. After a
 * change of keys the one that belongs to the old ledger is another one.
 */
export function publicKeysIn(
  stateDir: string,
  env: NodeJS.ProcessEnv,
): KeyObject[] {
  const keys = new Map<string, KeyObject>();
  const add = (load: () => KeyObject) => {
    try {
      const key = load();
      keys.set(publicKeyFingerprint(key), key);
    } catch {
      // No such file, or no key in it. Another one can fit.
    }
  };
  add(() => loadKeys({ stateDir, env }).publicKey);
  for (const name of readdirSync(stateDir).sort()) {
    if (name.endsWith('.pub')) add(() => loadPublicKey(join(stateDir, name)));
    if (/^keys(?:\.|$)/.test(name)) {
      add(() => loadPublicKey(join(stateDir, name, 'signing.pub')));
    }
  }
  return [...keys.values()];
}

/** The newest genuine line of the checkpoint file, for one ledger or for any. */
async function newestCheckpoint(
  stateDir: string,
  publicKey: KeyObject,
  ledger?: string,
): Promise<Checkpoint | undefined> {
  const path = join(stateDir, 'checkpoints.jsonl');
  if (!existsSync(path)) return undefined;
  let newest: Checkpoint | undefined;
  for await (const line of readLines(path, MAX_CHECKPOINT_BYTES)) {
    const found = readCheckpoint(line);
    if (found === undefined) continue;
    if (ledger !== undefined && found.ledger !== ledger) continue;
    // Lines of several processes can be a little out of order.
    if (found.ledger === newest?.ledger && found.seq < newest.seq) continue;
    const { seq, h, seal } = found;
    if (verifySeal(sealPreimage(found.ledger, seq, h), seal, publicKey)) {
      newest = found;
    }
  }
  return newest;
}

/** Makes the new ledger in a directory of its own. Returns its id. */
function fill(
  staging: string,
  keys: Keys,
  {
    previous,
    carried,
    policyDigest,
  }: {
    readonly previous: NonNullable<
      Parameters<typeof createLedger>[0]['previous']
    >;
    readonly carried: readonly OpenCall[];
    readonly policyDigest: string | undefined;
  },
): string {
  const ledger = createLedger({ stateDir: staging, keys, previous });
  try {
    ledger.transaction((tx) => {
      for (const call of carried) {
        tx.append({ kind: 'carried', ...call });
        const since = Date.parse(call.since);
        // Without an intent key: what it was made from is not known here. The
        // call is found by its tool and its identity.
        tx.run(
          `INSERT INTO actions (action_id, state, mode, effect, upstream, tool,
             iss, sub, intent_key, policy_digest, definition_digest, created_at,
             committed_at, settled_at, detail)
           VALUES (?, 'unknown', ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?)`,
          call.actionId,
          call.mode,
          call.effect,
          call.upstream,
          call.tool,
          call.identity.iss,
          call.identity.sub,
          call.policyDigest,
          call.definitionDigest,
          since,
          since,
          since,
          call.detail,
        );
      }
      if (policyDigest !== undefined) {
        const activatedBy = previous.operator;
        tx.append({ kind: 'policy', policyDigest, activatedBy });
        tx.setMeta(ACTIVE, policyDigest);
      }
    });
    return ledger.id;
  } finally {
    // Writes the log back into the file, so that one file is the whole ledger.
    ledger.close();
  }
}

/**
 * Gives the old files their new names and the new ones theirs. The ledger
 * itself comes last. Each old file has its second name before it loses the
 * first, so no moment is without a ledger and nothing is ever gone.
 */
function swap(
  stateDir: string,
  staging: string,
  suffix: string,
  newKeys: boolean,
): string[] {
  const at = (name: string) => join(stateDir, name);
  const kept: string[] = [];
  const undo: (() => void)[] = [];
  const keep = (name: string, as = `${name}.${suffix}`) => {
    if (!existsSync(at(name))) return;
    linkSync(at(name), at(as));
    undo.push(() => unlinkSync(at(as)));
    kept.push(at(as));
  };
  const move = (from: string, to: string) => {
    renameSync(from, to);
    undo.push(() => renameSync(to, from));
  };

  try {
    keep('ledger.db');
    // Only there when the file is too damaged for SQLite to write it back. It
    // goes with its ledger, and must not be taken for the log of the new one.
    keep('ledger.db-wal', `ledger.db.${suffix}-wal`);
    keep('checkpoints.jsonl');
    if (newKeys) {
      keep('keys/signing.pub', `ledger.db.${suffix}.pub`);
      if (existsSync(at('keys'))) {
        move(at('keys'), at(`keys.${suffix}`));
        kept.push(at(`keys.${suffix}`));
      }
      move(join(staging, 'keys'), at('keys'));
    }
    const checkpoints = at(`checkpoints.jsonl.${suffix}`);
    renameSync(join(staging, 'checkpoints.jsonl'), at('checkpoints.jsonl'));
    undo.push(() => {
      if (existsSync(checkpoints)) {
        linkSync(checkpoints, join(staging, 'old'));
        renameSync(join(staging, 'old'), at('checkpoints.jsonl'));
      } else {
        unlinkSync(at('checkpoints.jsonl'));
      }
    });
    syncDirectory(stateDir);
    const log = at('ledger.db-wal');
    if (existsSync(log)) {
      unlinkSync(log);
      undo.push(() => linkSync(at(`ledger.db.${suffix}-wal`), log));
    }
    renameSync(join(staging, 'ledger.db'), at('ledger.db'));
  } catch (error) {
    for (const step of undo.reverse()) step();
    throw new LedgerError('the new ledger could not be put in place', {
      cause: error,
    });
  }
  return kept;
}
