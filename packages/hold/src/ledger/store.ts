import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  statfsSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DatabaseSync,
  type SQLInputValue,
  type SQLOutputValue,
} from 'node:sqlite';
import { canonicalJson } from '../canonical.js';
import { syncDirectory } from '../directory.js';
import type { Keys } from '../keys.js';
import {
  assertRecordInput,
  chainHash,
  chainMac,
  type Checkpoint,
  type GenesisInput,
  type LedgerRecord,
  payloadCommitment,
  type PayloadPart,
  type RecordInput,
  sealPreimage,
} from './format.js';
import { SCHEMA, SCHEMA_VERSION } from './schema.js';

const BUSY_TIMEOUT_MS = 5_000;
const RESERVE_BYTES = 64 * 1024 * 1024;
const READ_BATCH = 200;

/** The ledger cannot be created or opened as asked. Base of the others. */
export class LedgerError extends Error {
  override name = 'LedgerError';
}

/**
 * Another process held the write lock for longer than the busy timeout.
 * Nothing was recorded, so a call that needed the record must not run. The
 * ledger stays usable, and the same transaction may be tried again.
 */
export class LedgerBusy extends LedgerError {
  override name = 'LedgerBusy';
}

/**
 * Free space is below the reserve, so no new intent is recorded and the call
 * must not run. Other records are still accepted.
 */
export class LedgerLowSpace extends LedgerError {
  override name = 'LedgerLowSpace';
}

/** The ledger is damaged. Only `ledger rotate` leads on from here. */
export class LedgerDamaged extends LedgerError {
  override name = 'LedgerDamaged';
}

/**
 * A write, a commit or a read failed, and what is on disk is no longer
 * certain. The process must exit without retrying, and must not send the call.
 * The ledger object is closed, and each later use of it throws this error.
 * The first error is the `cause`.
 */
export class LedgerFatal extends LedgerError {
  override name = 'LedgerFatal';
}

type Row = Record<string, SQLOutputValue>;

/** Queries on the committed state, or inside a transaction on its own state. */
export interface LedgerQueries {
  /** The first row of a `SELECT`. */
  get(sql: string, ...params: SQLInputValue[]): Row | undefined;
  /** Every row of a `SELECT`. */
  all(sql: string, ...params: SQLInputValue[]): Row[];
}

/**
 * One transaction. It ends when the function that received it returns.
 *
 * An error from any method dooms the transaction, also when the function
 * catches it. The one exception is `LedgerLowSpace`, which leaves room to
 * record a refusal in place of the intent.
 */
export interface LedgerTransaction extends LedgerQueries {
  /**
   * Appends one record. The ledger adds `v`, `seq`, `at` and `ledger`.
   *
   * @throws TypeError on a field that the format does not have, or that is
   * missing or malformed.
   * @throws LedgerLowSpace for an `intent` when free space is below the reserve.
   */
  append(input: RecordInput): { seq: number; at: string };
  /**
   * Stores a payload beside the trail and returns the commitment that a
   * record may carry. The same value again returns the same commitment, and a
   * different value for the same part throws.
   */
  putPayload(actionId: string, part: PayloadPart, value: unknown): string;
  /** The random key of an action, created on first use. It is secret. */
  actionKey(actionId: string): Uint8Array;
  /**
   * Runs one `INSERT INTO`, `UPDATE` or `DELETE FROM` on `actions`, `holds` or
   * `reservations`, and returns the number of rows changed.
   */
  run(sql: string, ...params: SQLInputValue[]): number;
  /** Sets a value in `meta`. The key `head` belongs to the ledger. */
  setMeta(key: string, value: string): void;
}

export interface Ledger extends LedgerQueries {
  /** The random id of this ledger, as in its genesis record. */
  readonly id: string;
  /**
   * Runs `fn` alone among all processes on this ledger and commits what it
   * did, or none of it when it throws. When this returns, the records are
   * durable and sealed. `fn` must be synchronous and short.
   *
   * After an error other than `LedgerFatal`, nothing was recorded. After a
   * `LedgerFatal`, the transaction may be in the ledger all the same.
   */
  transaction<T>(fn: (tx: LedgerTransaction) => T): T;
  /** The records from `fromSeq` on, in order, up to the newest commit. */
  read(fromSeq?: number): Generator<LedgerRecord, void, undefined>;
  close(): void;
}

export interface LedgerOptions {
  stateDir: string;
  keys: Pick<Keys, 'subkey' | 'keyId' | 'publicKeyFingerprint' | 'seal'>;
  /** The writer's clock, in milliseconds since the epoch. */
  now?: () => number;
  /** How long to wait for another writer. Default 5 seconds. */
  busyTimeoutMs?: number;
  /** Free bytes below which no intent is accepted. Default 64 MiB. */
  reserveBytes?: number;
}

/**
 * Creates `ledger.db` in an existing state directory, with its genesis record,
 * and opens it. An existing ledger is never touched. The tables and the
 * genesis record are one commit, so a crash leaves nothing that has to be
 * cleaned up before the next attempt. When this returns, the names of the new
 * files are on disk too, so a power loss cannot take the ledger away again.
 *
 * @throws LedgerError when there is a ledger already.
 */
export function createLedger(
  options: LedgerOptions & { previous?: GenesisInput['previous'] },
): Ledger {
  const { stateDir, keys, previous } = options;
  const path = join(stateDir, 'ledger.db');
  try {
    // Payloads are stored in clear, so the file starts private. SQLite gives
    // its companion files the same mode.
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw new LedgerError(`cannot create ${path}`, { cause: error });
    }
  }

  const id = randomBytes(16).toString('hex');
  return opening(path, options, (db) => {
    const ledger = new SqliteLedger(db, id, options);
    ledger.initialize({
      kind: 'genesis',
      format: 't1',
      keyId: keys.keyId(),
      publicKeyFingerprint: keys.publicKeyFingerprint(),
      ...(previous && { previous }),
    });
    try {
      syncDirectory(stateDir);
    } catch (error) {
      ledger.close();
      throw new LedgerError(
        `${path} was created, but its directory could not be flushed to disk`,
        { cause: error },
      );
    }
    return ledger;
  });
}

/**
 * Opens the ledger in the state directory and checks its integrity.
 *
 * @throws LedgerDamaged when the check fails.
 * @throws LedgerError when there is no ledger, or it was started with other
 * keys or written in another format.
 */
export function openLedger(options: LedgerOptions): Ledger {
  const { stateDir, keys } = options;
  const path = join(stateDir, 'ledger.db');
  // SQLite would create the file.
  if (!existsSync(path)) throw new LedgerError(`there is no ledger at ${path}`);

  return opening(path, options, (db) => {
    const check = db.prepare('PRAGMA quick_check(1)').get();
    if (check?.['quick_check'] !== 'ok') throw damaged(path);

    const version = db.prepare('PRAGMA user_version').get()?.['user_version'];
    if (version === 0) {
      throw new LedgerError(
        `${path} holds no ledger: its creation was not finished`,
      );
    }
    if (version !== SCHEMA_VERSION) {
      throw new LedgerError(
        `${path} was written by another version of this package`,
      );
    }

    const first = db.prepare('SELECT body FROM records WHERE seq = 0').get();
    if (first === undefined) throw damaged(path);
    const genesis = parseBody(first['body'], path);
    if (genesis['format'] !== 't1') {
      throw new LedgerError(`${path} is in a trail format that is not known`);
    }
    if (
      genesis['keyId'] !== keys.keyId() ||
      genesis['publicKeyFingerprint'] !== keys.publicKeyFingerprint()
    ) {
      throw new LedgerError(
        `${path} was started with other keys, and a ledger can only be continued with its own. Without them, start a new one that links to it with: mcpose-hold ledger rotate`,
      );
    }
    return new SqliteLedger(db, genesis['ledger'] as string, options);
  });
}

/** Connects, and closes the connection again when `use` throws. */
function opening(
  path: string,
  { busyTimeoutMs = BUSY_TIMEOUT_MS }: LedgerOptions,
  use: (db: DatabaseSync) => Ledger,
): Ledger {
  let db: DatabaseSync | undefined;
  let inPlace: DatabaseSync | undefined;
  try {
    inPlace = lockName(dirname(path), 'shared', busyTimeoutMs);
    db = new DatabaseSync(path);
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    const mode = db.prepare('PRAGMA journal_mode = WAL').get();
    if (mode?.['journal_mode'] !== 'wal') {
      throw new LedgerError(
        `${path} is on a filesystem without write-ahead logging`,
      );
    }
    db.exec('PRAGMA synchronous = FULL');
    // Makes a flush reach the drive on macOS. It has no effect elsewhere.
    db.exec('PRAGMA fullfsync = ON');
    // From the first read on, SQLite itself shows that the file is in use.
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
    inPlace.close();
    inPlace = undefined;
    return use(db);
  } catch (error) {
    quietly(() => db?.close());
    quietly(() => inPlace?.close());
    if (error instanceof LedgerError) throw error;
    switch (primaryCode(error)) {
      case SQLITE_BUSY:
        throw busy(error);
      case SQLITE_CORRUPT:
      case SQLITE_NOTADB:
        throw damaged(path, error);
      default:
        throw new LedgerError(`cannot open ${path}`, { cause: error });
    }
  }
}

/**
 * Locks which file has the name `ledger.db`. Whoever opens the ledger shares
 * the lock until SQLite knows that the file is in use, and a rotation has it
 * alone. Without it, a process could open the old file right before it loses
 * its name and read it right after: SQLite finds a write-ahead log by name, so
 * it would mix the log of the new ledger into the old file.
 *
 * The lock is an empty database that stays, and closing it gives up the lock.
 */
export function lockName(
  stateDir: string,
  how: 'shared' | 'alone',
  busyTimeoutMs = BUSY_TIMEOUT_MS,
): DatabaseSync {
  const path = join(stateDir, 'ledger.lock');
  closeSync(openSync(path, 'a', 0o600));
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec(how === 'alone' ? 'BEGIN EXCLUSIVE' : 'BEGIN');
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

interface Head {
  seq: number;
  h: string;
  m: string;
}

class SqliteLedger implements Ledger {
  readonly id: string;
  readonly #db: DatabaseSync;
  readonly #path: string;
  readonly #inode: string;
  readonly #options: LedgerOptions;
  readonly #chainKey: Uint8Array;
  readonly #checkpoints: number;
  #active = false;
  #closed = false;
  #failure: LedgerFatal | undefined;

  constructor(db: DatabaseSync, id: string, options: LedgerOptions) {
    this.id = id;
    this.#db = db;
    this.#options = options;
    this.#path = join(options.stateDir, 'ledger.db');
    this.#inode = inode(this.#path);
    this.#chainKey = options.keys.subkey('chain');
    this.#checkpoints = openCheckpoints(options.stateDir);
  }

  /** Creates the tables and the genesis record in one transaction. */
  initialize(genesis: GenesisInput): void {
    try {
      this.#commit((draft) => {
        const { n } = this.get('SELECT count(*) AS n FROM sqlite_schema')!;
        if (n !== 0) {
          throw new LedgerError(
            `${this.#path} exists already, and a ledger is never overwritten`,
          );
        }
        this.#sql(() => this.#db.exec(SCHEMA));
        draft.append(genesis);
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  transaction<T>(fn: (tx: LedgerTransaction) => T): T {
    return this.#commit((draft) => {
      draft.head = this.#readHead();
      const result = fn(draft.tx);
      if (typeof (result as { then?: unknown } | null)?.then === 'function') {
        // Its rejection says no more than the error below.
        void Promise.resolve(result).catch(() => {});
        throw new TypeError('a ledger transaction must be synchronous');
      }
      return result;
    });
  }

  #commit<T>(fn: (draft: Draft) => T): T {
    if (this.#active) throw new Error('ledger transactions cannot be nested');
    this.#sql(() => this.#db.exec('BEGIN IMMEDIATE'));

    this.#active = true;
    const draft = this.#draft();
    let result: T;
    let checkpoint: Checkpoint | undefined;
    try {
      this.#assertInPlace();
      result = fn(draft);
      if (draft.doomed) throw draft.doomed.error;
      checkpoint = this.#seal(draft);
      this.#sql(() => this.#db.exec('COMMIT'));
    } catch (error) {
      this.#rollBack(error);
      throw this.#failure ?? error;
    } finally {
      draft.live = false;
      this.#active = false;
    }

    if (checkpoint) this.#writeCheckpoint(checkpoint);
    return result;
  }

  #draft(): Draft {
    const step =
      <A extends unknown[], R>(run: (...args: A) => R) =>
      (...args: A): R => {
        if (!draft.live) throw new Error('this ledger transaction has ended');
        if (draft.doomed) throw draft.doomed.error;
        try {
          return run(...args);
        } catch (error) {
          if (!(error instanceof LedgerLowSpace)) draft.doomed = { error };
          throw error;
        }
      };

    const draft: Draft = {
      live: true,
      doomed: undefined,
      head: undefined,
      appended: undefined,
      append: (input) => this.#append(draft, input),
      tx: {
        append: step((input: RecordInput) => {
          if ((input.kind as string) === 'genesis') {
            throw new TypeError('only a new ledger has a genesis record');
          }
          return draft.append(input);
        }),
        putPayload: step((actionId: string, part: PayloadPart, value) =>
          this.#putPayload(actionId, part, value),
        ),
        actionKey: step((actionId: string) => this.#actionKey(actionId)),
        run: step((sql: string, ...params: SQLInputValue[]) => {
          if (!STATE_WRITE.test(sql)) {
            throw new TypeError(
              'run() accepts one INSERT INTO, UPDATE or DELETE FROM on a state table',
            );
          }
          return this.#run(sql, ...params);
        }),
        setMeta: step((key: string, value: string) => {
          if (key === 'head') throw new TypeError('"head" is not yours to set');
          this.#setMeta(key, value);
        }),
        get: step((sql: string, ...params: SQLInputValue[]) =>
          this.get(sql, ...params),
        ),
        all: step((sql: string, ...params: SQLInputValue[]) =>
          this.all(sql, ...params),
        ),
      },
    };
    return draft;
  }

  #append(
    draft: Draft,
    input: RecordInput | GenesisInput,
  ): { seq: number; at: string } {
    // From here on only this copy counts: what is checked, chained and stored
    // cannot differ, whatever getters or toJSON methods the input has.
    const fields = plainCopy(input) as Record<string, unknown>;
    assertRecordInput(fields);
    if (fields['kind'] === 'intent') this.#assertFreeSpace();

    const seq = draft.head === undefined ? 0 : draft.head.seq + 1;
    const at = new Date((this.#options.now ?? Date.now)()).toISOString();
    const body = { ...fields, v: 1, seq, at, ledger: this.id };
    const h = chainHash(draft.head?.h ?? '', body);
    const m = chainMac(this.#chainKey, draft.head?.m ?? '', body);
    this.#run(
      'INSERT INTO records (seq, body, h, m) VALUES (?, ?, ?, ?)',
      seq,
      canonicalJson(body),
      h,
      m,
    );
    draft.head = { seq, h, m };
    draft.appended = at;
    return { seq, at };
  }

  #putPayload(actionId: string, part: PayloadPart, value: unknown): string {
    if (value === undefined) {
      throw new TypeError('undefined cannot be stored as a payload');
    }
    const text = canonicalJson(value);
    const stored = this.get(
      'SELECT body FROM payloads WHERE action_id = ? AND part = ?',
      actionId,
      part,
    );
    if (stored === undefined) {
      this.#run(
        'INSERT INTO payloads (action_id, part, body) VALUES (?, ?, ?)',
        actionId,
        part,
        text,
      );
    } else if (stored['body'] !== text) {
      throw new Error(
        `action ${actionId} already has a different payload for "${part}"`,
      );
    }
    return payloadCommitment(
      this.#actionKey(actionId),
      part,
      JSON.parse(text) as unknown,
    );
  }

  #actionKey(actionId: string): Uint8Array {
    const row = this.get(
      'SELECT key FROM action_keys WHERE action_id = ?',
      actionId,
    );
    if (row !== undefined) return row['key'] as Uint8Array;
    const key = new Uint8Array(randomBytes(32));
    this.#run(
      'INSERT INTO action_keys (action_id, key) VALUES (?, ?)',
      actionId,
      key,
    );
    return key;
  }

  /** Seals the last record of the transaction, if it appended any. */
  #seal({ head, appended }: Draft): Checkpoint | undefined {
    if (head === undefined || appended === undefined) return undefined;
    const { seq, h } = head;
    const seal = this.#options.keys.seal(sealPreimage(this.id, seq, h));
    this.#run('UPDATE records SET seal = ? WHERE seq = ?', seal, seq);
    this.#setMeta('head', canonicalJson(head));
    return { ledger: this.id, seq, h, seal, at: appended };
  }

  /** The head in `meta`, which must be the sealed last record. */
  #readHead(): Head {
    const last = this.get(
      'SELECT seq, h, m, seal FROM records ORDER BY seq DESC LIMIT 1',
    );
    const meta = this.get("SELECT v FROM meta WHERE k = 'head'");
    if (last !== undefined && last['seal'] !== null) {
      const head = {
        seq: last['seq'] as number,
        h: last['h'] as string,
        m: last['m'] as string,
      };
      if (meta?.['v'] === canonicalJson(head)) return head;
    }
    throw damaged(this.#path);
  }

  #setMeta(key: string, value: string): void {
    this.#run(
      'INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v',
      key,
      value,
    );
  }

  #run(sql: string, ...params: SQLInputValue[]): number {
    return this.#sql(() =>
      Number(this.#db.prepare(sql).run(...params).changes),
    );
  }

  get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    assertSelect(sql);
    return this.#sql(() => this.#db.prepare(sql).get(...params));
  }

  all(sql: string, ...params: SQLInputValue[]): Row[] {
    assertSelect(sql);
    return this.#sql(() => this.#db.prepare(sql).all(...params));
  }

  *read(fromSeq = 0): Generator<LedgerRecord, void, undefined> {
    // In batches that are each read to the end: a statement left open would
    // pin an old state of the ledger and make the next transaction fail.
    for (let next = fromSeq; ;) {
      const rows = this.all(
        'SELECT seq, body, h, m, seal FROM records WHERE seq >= ? ORDER BY seq LIMIT ?',
        next,
        READ_BATCH,
      );
      for (const row of rows) {
        const seq = row['seq'] as number;
        yield {
          seq,
          body: parseBody(row['body'], this.#path),
          h: row['h'] as string,
          m: row['m'] as string,
          ...(row['seal'] !== null && { seal: row['seal'] as string }),
        };
        next = seq + 1;
      }
      if (rows.length < READ_BATCH) return;
    }
  }

  close(): void {
    if (this.#active) throw new Error('a ledger transaction is still open');
    this.#release();
  }

  #release(): void {
    if (this.#closed) return;
    this.#closed = true;
    closeSync(this.#checkpoints);
    this.#db.close();
  }

  /**
   * Every use of the database goes through here. Only a wait for a lock that
   * ran out before a transaction began is harmless; any other error is final.
   */
  #sql<T>(use: () => T): T {
    if (this.#failure) throw this.#failure;
    if (this.#closed) throw new LedgerError('the ledger is closed');
    try {
      return use();
    } catch (error) {
      if (!this.#active && primaryCode(error) === SQLITE_BUSY) {
        throw busy(error);
      }
      this.#fail('an operation on the ledger failed', error);
    }
  }

  #fail(what: string, cause: unknown): never {
    this.#failure = new LedgerFatal(
      `${what}, and this process must exit: ${(cause as Error).message}`,
      { cause },
    );
    if (!this.#active) quietly(() => this.#release());
    throw this.#failure;
  }

  #rollBack(cause: unknown): void {
    if (!this.#failure) {
      try {
        this.#db.exec('ROLLBACK');
        return;
      } catch {
        this.#failure = new LedgerFatal(
          'a ledger transaction could not be undone, and this process must exit',
          { cause },
        );
      }
    }
    // SQLite may have rolled back already, and then a ROLLBACK throws. Closing
    // undoes whatever is left and gives up the lock.
    quietly(() => this.#release());
  }

  /**
   * A wrapper that outlives its ledger file would record into a file that
   * nobody will read again, and would count limits that nobody shares.
   */
  #assertInPlace(): void {
    let found: unknown;
    try {
      if (inode(this.#path) === this.#inode) return;
    } catch (error) {
      found = error;
    }
    this.#fail(
      'the ledger file was moved or replaced',
      found ?? new Error(`${this.#path} is another file now`),
    );
  }

  #assertFreeSpace(): void {
    const { stateDir, reserveBytes = RESERVE_BYTES } = this.#options;
    let free: number;
    try {
      const { bavail, bsize } = statfsSync(stateDir);
      free = bavail * bsize;
    } catch (error) {
      this.#fail('free space could not be read', error);
    }
    if (free < reserveBytes) {
      throw new LedgerLowSpace(
        `${free} bytes are free in ${stateDir}, and a new intent needs a reserve of ${reserveBytes}`,
      );
    }
  }

  /** One write per line, so that lines of several processes do not mix. */
  #writeCheckpoint(checkpoint: Checkpoint): void {
    const line = Buffer.from(`${canonicalJson(checkpoint)}\n`);
    try {
      const written = writeSync(this.#checkpoints, line);
      if (written !== line.length) throw new Error('the line was cut short');
    } catch (error) {
      this.#fail(
        'the transaction is recorded but its checkpoint is not',
        error,
      );
    }
  }
}

/** A transaction in progress, seen from the ledger. */
interface Draft {
  live: boolean;
  /** The first error of a step, which no `catch` in `fn` can undo. */
  doomed: { error: unknown } | undefined;
  /** The newest record, this transaction's own included. */
  head: Head | undefined;
  /** The time of the last record appended here. */
  appended: string | undefined;
  append(input: RecordInput | GenesisInput): { seq: number; at: string };
  tx: LedgerTransaction;
}

const SQLITE_BUSY = 5;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/** The SQLite result code without its extended part. */
export function primaryCode(error: unknown): number | undefined {
  const { errcode } = error as { errcode?: number };
  return errcode === undefined ? undefined : errcode & 0xff;
}

function busy(cause: unknown): LedgerBusy {
  return new LedgerBusy(
    'another process kept the ledger locked, and nothing was recorded',
    { cause },
  );
}

function damaged(path: string, cause?: unknown): LedgerDamaged {
  return new LedgerDamaged(
    `${path} is damaged. Keep the file, and start a new ledger that links to it with: mcpose-hold ledger rotate`,
    { cause },
  );
}

/** An `OR ROLLBACK` clause would end the transaction, so no `OR` is accepted. */
const STATE_WRITE =
  /^\s*(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:actions|holds|reservations)\b/i;

function assertSelect(sql: string): void {
  if (!/^\s*SELECT\b/i.test(sql)) {
    throw new TypeError('only a SELECT is accepted here');
  }
}

function plainCopy(value: unknown): unknown {
  return JSON.parse(canonicalJson(value));
}

function parseBody(text: unknown, path: string): Record<string, unknown> {
  try {
    return JSON.parse(text as string) as Record<string, unknown>;
  } catch (error) {
    throw damaged(path, error);
  }
}

function inode(path: string): string {
  const { dev, ino } = statSync(path, { bigint: true });
  return `${dev}:${ino}`;
}

/** Opens `checkpoints.jsonl` and ends a line that a crash cut short. */
function openCheckpoints(stateDir: string): number {
  const fd = openSync(join(stateDir, 'checkpoints.jsonl'), 'a+', 0o600);
  const { size } = fstatSync(fd);
  const last = Buffer.alloc(1);
  if (size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10) {
    writeSync(fd, '\n');
  }
  return fd;
}

function quietly(run: () => void): void {
  try {
    run();
  } catch {
    // An earlier error is already on its way to the caller.
  }
}
