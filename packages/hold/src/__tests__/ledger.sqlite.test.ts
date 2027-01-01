import { type ChildProcess, fork } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Keys } from '../keys.js';
import {
  createLedger,
  type Ledger,
  LedgerBusy,
  LedgerDamaged,
  LedgerError,
  LedgerFatal,
  type LedgerOptions,
  openLedger,
} from '../ledger/store.js';
import {
  checkpointLines,
  checkTrail,
  compileSources,
  newKeys,
  samples,
} from './ledger.helpers.js';

let stateDir: string;
let path: string;
let keys: Keys;
let opened: Ledger[];

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'mcpose-hold-sqlite-'));
  path = join(stateDir, 'ledger.db');
  keys = newKeys(stateDir);
  opened = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const ledger of opened) ledger.close();
  rmSync(stateDir, { recursive: true, force: true });
});

function create(): Ledger {
  const ledger = createLedger({ stateDir, keys });
  opened.push(ledger);
  return ledger;
}

function open(options: Partial<LedgerOptions> = {}): Ledger {
  const ledger = openLedger({ stateDir, keys, ...options });
  opened.push(ledger);
  return ledger;
}

const sealedSeqs = (ledger: Ledger) =>
  checkTrail(ledger.read(), keys.publicKey, keys.subkey('chain'));

const addStart = (ledger: Ledger) =>
  ledger.transaction((tx) => tx.append(samples.start));

/** Runs statements on a connection of its own, as another program would. */
function outside(sql: string): void {
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
}

function thrownBy(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the action to throw');
}

/** Opens a ledger and hands over the connection that it uses. */
function openWithConnection(): { ledger: Ledger; db: DatabaseSync } {
  const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
  const ledger = open();
  // The first one only locks the name of the file.
  const db = exec.mock.contexts.at(-1) as DatabaseSync;
  exec.mockRestore();
  return { ledger, db };
}

describe('the ledger file', () => {
  it.skipIf(process.platform === 'win32')('is private from the start', () => {
    const ledger = create();
    addStart(ledger);
    for (const name of ['ledger.db', 'ledger.db-wal', 'checkpoints.jsonl']) {
      expect(statSync(join(stateDir, name)).mode & 0o777).toBe(0o600);
    }
  });

  it('is written with a log, full flushes and a busy timeout', () => {
    create();
    const { db } = openWithConnection();
    const read = (name: string) =>
      Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0];
    expect({
      journal_mode: read('journal_mode'),
      synchronous: read('synchronous'),
      fullfsync: read('fullfsync'),
      busy_timeout: read('busy_timeout'),
    }).toEqual({
      journal_mode: 'wal',
      synchronous: 2,
      fullfsync: 1,
      busy_timeout: 5000,
    });
  });

  it('is refused when it fails the integrity check', () => {
    const ledger = create();
    ledger.transaction((tx) => {
      for (let i = 0; i < 300; i++) tx.append(samples.intent);
    });
    ledger.close();
    const bytes = readFileSync(path);
    bytes.fill(0xff, 40_960, 45_056);
    writeFileSync(path, bytes);

    const error = thrownBy(() => open());
    expect(error).toBeInstanceOf(LedgerDamaged);
    expect(error.message).toContain('ledger rotate');
  });

  it('is refused when it is no database', () => {
    writeFileSync(path, 'x'.repeat(5000));
    const error = thrownBy(() => open());
    expect(error).toBeInstanceOf(LedgerDamaged);
    expect(error.message).toContain('ledger rotate');
    expect(() => create()).toThrow(LedgerDamaged);
    expect(readFileSync(path, 'utf8')).toBe('x'.repeat(5000));
  });

  it('can be created after a creation that was cut short', () => {
    writeFileSync(path, '');
    expect(() => open()).toThrow(/creation was not finished/);
    expect(sealedSeqs(create())).toEqual([0]);
  });

  it.each([
    ['no genesis record', 'DELETE FROM records', LedgerDamaged],
    ['an unreadable record', "UPDATE records SET body = '{'", LedgerDamaged],
    ['a newer schema', 'PRAGMA user_version = 99', /another version/],
    [
      'an unknown format',
      "UPDATE records SET body = json_set(body, '$.format', 't2')",
      /format that is not known/,
    ],
  ])('is refused with %s', (_, sql, expected) => {
    create().close();
    outside(sql);
    expect(() => open()).toThrow(expected);
  });

  it.each([
    ['a head that is not the last record', 'DELETE FROM records WHERE seq = 2'],
    ['no head', "DELETE FROM meta WHERE k = 'head'"],
    ['an unsealed last record', 'UPDATE records SET seal = NULL WHERE seq = 2'],
    ['a changed last hash', "UPDATE records SET h = 'x' WHERE seq = 2"],
    ['no records', 'DELETE FROM records'],
  ])('is not extended with %s', (_, sql) => {
    const ledger = create();
    addStart(ledger);
    addStart(ledger);
    outside(sql);
    const before = [...ledger.read()];
    expect(() => addStart(ledger)).toThrow(LedgerDamaged);
    expect([...ledger.read()]).toEqual(before);
  });

  it('is not written once another file has its name', () => {
    const ledger = create();
    const moved = join(stateDir, 'old.db');
    renameSync(path, moved);
    expect(() => addStart(ledger)).toThrow(LedgerFatal);

    copyFileSync(moved, path);
    const second = open();
    rmSync(path);
    writeFileSync(join(stateDir, 'new'), '');
    renameSync(join(stateDir, 'new'), path);
    expect(() => addStart(second)).toThrow(/moved or replaced/);
  });
});

describe('a lock held by another writer', () => {
  it('means that nothing was recorded, and the ledger stays usable', () => {
    create();
    const ledger = open({ busyTimeoutMs: 20 });
    const other = new DatabaseSync(path);
    other.exec('BEGIN IMMEDIATE');
    const fn = vi.fn<() => void>();
    expect(() => ledger.transaction(fn)).toThrow(LedgerBusy);
    expect(fn).not.toHaveBeenCalled();
    // Reading does not need the lock.
    expect(sealedSeqs(ledger)).toEqual([0]);
    other.exec('ROLLBACK');
    other.close();
    addStart(ledger);
    expect(sealedSeqs(ledger)).toEqual([0, 1]);
  });

  it('is reported in the same way while a ledger is created', () => {
    writeFileSync(path, '');
    const other = new DatabaseSync(path);
    other.exec('PRAGMA journal_mode = WAL; BEGIN IMMEDIATE');
    expect(() => createLedger({ stateDir, keys, busyTimeoutMs: 20 })).toThrow(
      LedgerBusy,
    );
    other.close();
    expect(sealedSeqs(create())).toEqual([0]);
  });
});

describe('a failed write', () => {
  /** Leaves `pages` more pages before the database counts as full. */
  function fill(db: DatabaseSync, pages: number): void {
    const { page_count } = db.prepare('PRAGMA page_count').get()!;
    db.exec(`PRAGMA max_page_count = ${Number(page_count) + pages}`);
  }

  it('on a full database keeps the first error and records nothing', () => {
    create();
    const { ledger, db } = openWithConnection();
    fill(db, 3);
    const failures: unknown[] = [];
    const error = thrownBy(() =>
      ledger.transaction((tx) => {
        tx.append(samples.intent);
        try {
          tx.putPayload('a-1', 'arguments', 'x'.repeat(100_000));
        } catch (error) {
          failures.push(error);
        }
        // SQLite has rolled back by now, so any of these would commit alone.
        for (const next of [
          () => tx.append(samples.outcome),
          () => tx.setMeta('k', 'v'),
          () => tx.get('SELECT 1'),
        ]) {
          failures.push(thrownBy(next));
        }
      }),
    );
    expect(error).toBeInstanceOf(LedgerFatal);
    expect(failures).toEqual([error, error, error, error]);
    expect(error.cause).toMatchObject({ errcode: 13 });

    const after = open();
    expect(sealedSeqs(after)).toEqual([0]);
    expect(after.all('SELECT * FROM meta')).toHaveLength(1);
    expect(after.all('SELECT * FROM payloads')).toEqual([]);
    expect(checkpointLines(stateDir)).toHaveLength(1);
  });

  it('ends the use of the ledger object, and gives up the lock', () => {
    create();
    const { ledger, db } = openWithConnection();
    fill(db, 1);
    const error = thrownBy(() =>
      ledger.transaction((tx) =>
        tx.putPayload('a', 'note', 'x'.repeat(50_000)),
      ),
    );
    expect(error).toBeInstanceOf(LedgerFatal);
    expect(thrownBy(() => addStart(ledger))).toBe(error);
    expect(thrownBy(() => ledger.get('SELECT 1'))).toBe(error);
    expect(thrownBy(() => ledger.read().next())).toBe(error);
    ledger.close();
    addStart(open({ busyTimeoutMs: 0 }));
  });

  it('includes a refused constraint', () => {
    const ledger = create();
    const insert = `INSERT INTO reservations
      (action_id, limit_id, scope_tag, amount, decimals, committed_at)
      VALUES ('a', 'l', 't', '1', 0, 0)`;
    expect(() =>
      ledger.transaction((tx) => {
        tx.run(insert);
        tx.run(insert);
      }),
    ).toThrow(LedgerFatal);
    expect(open().all('SELECT * FROM reservations')).toEqual([]);
  });

  it.each(['COMMIT', 'ROLLBACK'])('at %s is final', (statement) => {
    const ledger = create();
    const exec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      sql,
    ) {
      if (sql === statement) {
        // Even a lock error: only before a transaction is it harmless.
        throw Object.assign(new Error('disk I/O error'), { errcode: 5 });
      }
      exec.call(this, sql);
    });
    const boom = new Error('boom');
    const error = thrownBy(() =>
      ledger.transaction((tx) => {
        tx.append(samples.intent);
        if (statement === 'ROLLBACK') throw boom;
      }),
    );
    expect(error).toBeInstanceOf(LedgerFatal);
    if (statement === 'ROLLBACK') expect(error.cause).toBe(boom);
    else expect(error.message).toContain('disk I/O error');
    vi.restoreAllMocks();

    const after = open({ busyTimeoutMs: 0 });
    expect(sealedSeqs(after)).toEqual([0]);
    addStart(after);
  });

  it.runIf(process.platform === 'linux')(
    'of a checkpoint is final, and says that the records are there',
    () => {
      create().close();
      rmSync(join(stateDir, 'checkpoints.jsonl'));
      symlinkSync('/dev/full', join(stateDir, 'checkpoints.jsonl'));
      const ledger = open();
      const error = thrownBy(() => addStart(ledger));
      expect(error).toBeInstanceOf(LedgerFatal);
      expect(error.message).toContain('is recorded');
      expect(thrownBy(() => addStart(ledger))).toBe(error);

      rmSync(join(stateDir, 'checkpoints.jsonl'));
      expect(sealedSeqs(open())).toEqual([0, 1]);
    },
  );
});

describe('the checkpoint file', () => {
  it('gets a new line after one that was cut short', () => {
    create().close();
    const file = join(stateDir, 'checkpoints.jsonl');
    appendFileSync(file, '{"at":"20');
    addStart(open());
    const lines = readFileSync(file, 'utf8').split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe('{"at":"20');
    expect(JSON.parse(lines[2]!)).toMatchObject({ seq: 1 });
  });
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'reports a state directory that cannot be written',
  () => {
    chmodSync(stateDir, 0o500);
    try {
      expect(() => create()).toThrow(LedgerError);
    } finally {
      chmodSync(stateDir, 0o700);
    }
  },
);

const inProcesses = { timeout: 120_000, tags: ['processes'] };
describe('several processes on one ledger', inProcesses, () => {
  let script: string;
  let children: ChildProcess[];

  beforeEach(() => {
    children = [];
    const js = join(stateDir, 'js');
    compileSources(js);
    script = join(js, 'worker.js');
    // Usage: worker.js <state dir> <job> <samples>. It says "ready", waits for
    // a message, does its job, and reports the result.
    writeFileSync(
      script,
      `import { DatabaseSync } from 'node:sqlite';
import { loadKeys } from './keys.js';
import { createLedger, LedgerBusy, openLedger } from './ledger/store.js';

const [, , stateDir, job, json] = process.argv;
const samples = JSON.parse(json);
const keys = loadKeys({ stateDir, env: {} });
const tell = (message) => new Promise((done) => process.send(message, done));

/** Dies at a commit: just before it, or before it returns. */
function dieAtCommit(when) {
  const { exec } = DatabaseSync.prototype;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql !== 'COMMIT') return exec.call(this, sql);
    if (when === 'after') exec.call(this, sql);
    process.kill(process.pid, 'SIGKILL');
  };
}

const jobs = {
  create() {
    try {
      createLedger({ stateDir, keys }).close();
      return 'created';
    } catch (error) {
      return error.name;
    }
  },
  async append() {
    const ledger = openLedger({ stateDir, keys, busyTimeoutMs: 60_000 });
    for (let i = 0; i < 100; i++) {
      ledger.transaction((tx) => {
        tx.append({ ...samples.start, writer: String(process.pid) });
        if (i % 2) tx.append(samples.outcome);
      });
      // Gives the other process a turn, which the lock alone does not promise.
      await new Promise((done) => setTimeout(done, 1));
    }
    ledger.close();
  },
  spend() {
    const ledger = openLedger({ stateDir, keys });
    const result = { granted: 0, refused: 0, busy: 0 };
    for (let i = 0; i < 1000; i++) {
      try {
        const granted = ledger.transaction((tx) => {
          const row = tx.get("SELECT amount FROM reservations WHERE action_id = 'total'");
          const next = Number(row.amount) + 7;
          if (next > 2000) return false;
          tx.run("UPDATE reservations SET amount = ? WHERE action_id = 'total'", String(next));
          return true;
        });
        result[granted ? 'granted' : 'refused']++;
      } catch (error) {
        if (!(error instanceof LedgerBusy)) throw error;
        result.busy++;
      }
    }
    ledger.close();
    return result;
  },
  async loop() {
    const ledger = openLedger({ stateDir, keys });
    for (;;) await tell(ledger.transaction((tx) => tx.append(samples.intent)).seq);
  },
  before: () => dieAtCommit('before') ?? jobs.append(),
  after: () => dieAtCommit('after') ?? jobs.append(),
};

process.once('message', async () => {
  await tell({ result: await jobs[job]() });
  process.disconnect();
});
await tell('ready');
`,
    );
  });

  afterEach(async () => {
    // Only children of this test, and only those that still run.
    await Promise.all(
      children
        .filter(({ exitCode, signalCode }) => (exitCode ?? signalCode) === null)
        .map(
          (child) =>
            new Promise((resolve) => {
              child.once('exit', resolve);
              child.kill('SIGKILL');
            }),
        ),
    );
  });

  /** Starts a worker that waits for its message. */
  function start(job: string): Promise<ChildProcess> {
    return new Promise((resolve, reject) => {
      const child = fork(script, [stateDir, job, JSON.stringify(samples)], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        execArgv: [],
      });
      children.push(child);
      child.once('error', reject);
      child.once('message', () => resolve(child));
      child.once('exit', () => reject(new Error('the worker died early')));
    });
  }

  /** Lets a worker go. Resolves with its result, or the signal that ended it. */
  function finish(child: ChildProcess): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let result: unknown;
      let stderr = '';
      child.stderr!.on('data', (text) => (stderr += String(text)));
      child.on('message', (message) => ({ result } = message as never));
      child.once('close', (code, signal) => {
        if (signal !== null) resolve(signal);
        else if (code === 0) resolve(result);
        else reject(new Error(stderr));
      });
      child.send('go');
    });
  }

  async function race(jobs: string[]): Promise<unknown[]> {
    const workers = await Promise.all(jobs.map(start));
    return Promise.all(workers.map(finish));
  }

  it('form one dense, valid chain', async () => {
    const ledger = create();
    await race(['append', 'append']);
    const records = [...ledger.read()];
    expect(records).toHaveLength(301);
    expect(sealedSeqs(ledger)).toHaveLength(201);
    const writers = records
      .map(({ body }) => body['writer'])
      .filter((writer) => writer !== undefined);
    expect(new Set(writers).size).toBe(2);
    // They took turns, and did not run one after the other.
    expect(writers.indexOf(writers.at(-1)!)).toBeLessThan(100);

    const seqs = checkpointLines(stateDir).map(
      (line) => (line as { seq: number }).seq,
    );
    expect(seqs.sort((a, b) => a - b)).toEqual(sealedSeqs(ledger));
  });

  it('never pass a ceiling that they read, check and update', async () => {
    const ledger = create();
    ledger.transaction((tx) =>
      tx.run(`INSERT INTO reservations
        (action_id, limit_id, scope_tag, amount, decimals, committed_at)
        VALUES ('total', 'l', 't', '0', 0, 0)`),
    );
    const results = (await race(['spend', 'spend', 'spend'])) as {
      granted: number;
      refused: number;
      busy: number;
    }[];
    const sum = (key: 'granted' | 'refused' | 'busy') =>
      results.reduce((total, result) => total + result[key], 0);
    expect(sum('granted') + sum('refused') + sum('busy')).toBe(3000);
    // 285 grants of 7 make 1995, and one more would pass 2000.
    expect(sum('granted')).toBe(285);
    expect(ledger.get('SELECT amount FROM reservations')).toMatchObject({
      amount: '1995',
    });
  });

  it('create one ledger between them', async () => {
    const results = await race(Array.from({ length: 6 }, () => 'create'));
    expect(results.filter((result) => result === 'created')).toHaveLength(1);
    expect(
      results.filter(
        (r) => !['created', 'LedgerError', 'LedgerBusy'].includes(r as string),
      ),
    ).toEqual([]);
    expect(sealedSeqs(open())).toEqual([0]);
  });

  it.each([
    ['before', [0]],
    ['after', [0, 1]],
  ])(
    'find a whole ledger when one dies %s its commit',
    async (when, sealed) => {
      const ledger = create();
      expect(await race([when])).toEqual(['SIGKILL']);
      expect(sealedSeqs(ledger)).toEqual(sealed);
      // The writer never saw the commit return, so it wrote no checkpoint.
      expect(checkpointLines(stateDir)).toHaveLength(1);
      addStart(ledger);
      expect(sealedSeqs(open())).toHaveLength(sealed.length + 1);
    },
  );

  it('keep every acknowledged commit when killed at any moment', async () => {
    create().close();
    let acknowledged = 0;
    for (let round = 0; round < 8; round++) {
      const child = await start('loop');
      child.on('message', (seq) => (acknowledged = seq as number));
      const done = finish(child);
      await new Promise((resolve) => setTimeout(resolve, 20 + round * 11));
      child.kill('SIGKILL');
      expect(await done).toBe('SIGKILL');

      const ledger = open();
      expect(sealedSeqs(ledger).at(-1)).toBeGreaterThanOrEqual(acknowledged);
      ledger.close();
    }
    expect(acknowledged).toBeGreaterThan(0);
  });
});
