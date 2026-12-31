// usage: node harness.mjs <kill|shared|control|contention|full> <log.jsonl> [kills]
//
// kill        kill the writer, reopen, check; nothing else has the ledger open
// shared      the same while another connection stays open, with frequent
//             checkpoints, so the write-ahead log outlives each writer
// control     kill, with a writer that breaks the order on purpose
// contention  three processes spend from one limit row
// full        write until PRAGMA max_page_count is reached, then raise it
//
// Exit code 0: every assertion held. 1: a fault was found (expected for control).
import { execFileSync, fork } from 'node:child_process';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLedger } from './ledger.mjs';

const [, , scenario, logPath, killsArg] = process.argv;
const KILLS = Number(killsArg ?? 2000);
const MAX_DELAY_MS = 50;
const here = path.dirname(fileURLToPath(import.meta.url));

const dir = execFileSync('mktemp', ['-d', '/var/tmp/ledger-crash.XXXXXXXX'])
  .toString()
  .trim();
const children = new Set();
process.on('exit', () => {
  for (const child of children) child.kill('SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
]) {
  process.on(signal, () => process.exit(code));
}

const TMPFS = 0x01021994;
if (fs.statfsSync(dir).type === TMPFS) {
  throw new Error(`${dir} is on tmpfs, where a flush means nothing`);
}

const log = fs.openSync(logPath, 'w');
const write = (entry) => fs.writeSync(log, `${JSON.stringify(entry)}\n`);
write({
  t: 'start',
  scenario,
  node: process.version,
  sqlite: process.versions.sqlite,
  kernel: `${os.type()} ${os.release()} ${os.arch()}`,
  cpu: os.cpus()[0].model.trim(),
  filesystem: execFileSync('findmnt', ['-no', 'FSTYPE,OPTIONS', '-T', dir])
    .toString()
    .trim(),
  at: new Date().toISOString(),
});

/** stderr of every child, with process ids masked: line -> times seen. */
const stderrLines = {};
function start(script, args) {
  const child = fork(path.join(here, script), args.map(String), {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  children.add(child);
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  child.on('close', () => {
    children.delete(child);
    for (const line of stderr.split('\n').filter(Boolean)) {
      const key = line.replace(/node:\d+/, 'node:PID');
      stderrLines[key] = (stderrLines[key] ?? 0) + 1;
    }
  });
  return child;
}

/** Runs the writer until the kill. Resolves once every sent message is read. */
function runAndKill(args, delayMs) {
  return new Promise((resolve) => {
    const child = start('writer.mjs', args);
    const acks = [];
    let settings;
    child.on('message', (message) => {
      if (message.t === 'opening') {
        setTimeout(() => child.kill('SIGKILL'), delayMs);
      } else if (message.t === 'open') settings = message.pragmas;
      else acks.push(message);
    });
    let left = 2;
    let signal;
    const settle = () => --left === 0 && resolve({ acks, settings, signal });
    child.on('disconnect', settle);
    child.on('close', (_code, by) => {
      signal = by;
      settle();
    });
  });
}

async function killRuns({ fault = 'none', shared = false }) {
  const file = path.join(dir, 'ledger.db');
  const effectsFile = path.join(dir, 'effects.txt');
  fs.writeFileSync(effectsFile, '');
  const db = openLedger(file);
  db.exec(
    'CREATE TABLE records(seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, action TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(action, kind))',
  );
  if (!shared) db.close();

  const acked = { intent: new Set(), outcome: new Set() };
  const sum = {
    kills: 0,
    notKilled: 0,
    killedBeforeOpen: 0,
    killedBeforeFirstIntent: 0,
    killedWithIntentOpen: 0,
    walPresentAtReopen: 0,
    acknowledgedCommits: 0,
    lostAcknowledgedCommits: 0,
    committedButNotAcknowledged: 0,
    effects: 0,
    tornEffectLines: 0,
    effectsWithoutIntent: 0,
    outcomesWithoutIntent: 0,
    outcomesWithoutEffect: 0,
    integrityFailures: 0,
    intentsWithoutOutcome: 0,
  };
  let settings;
  const lost = new Set();
  const orphans = new Set();

  for (let round = 0; round < KILLS; round++) {
    const delayMs = Math.floor(Math.random() * (MAX_DELAY_MS + 1));
    const run = await runAndKill(
      [file, effectsFile, round, shared ? 50 : 0, fault],
      delayMs,
    );
    settings ??= run.settings;
    if (run.signal === 'SIGKILL') sum.kills++;
    else sum.notKilled++;
    for (const { kind, action } of run.acks) acked[kind].add(action);

    const walBytes =
      fs.statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0;
    const check = openLedger(file);
    const integrity = check
      .prepare('PRAGMA integrity_check')
      .all()
      .map((row) => row.integrity_check)
      .join('; ');
    const rows = { intent: new Set(), outcome: new Set() };
    for (const row of check.prepare('SELECT kind, action FROM records').all()) {
      rows[row.kind].add(row.action);
    }
    check.close();

    const text = fs.readFileSync(effectsFile, 'utf8');
    const torn = text !== '' && !text.endsWith('\n');
    if (torn) fs.appendFileSync(effectsFile, '\n');
    const done = new Set(text.split('\n').filter(Boolean));

    // All rounds so far are checked again, not only this one.
    let newLost = 0;
    for (const kind of ['intent', 'outcome']) {
      for (const action of acked[kind].difference(rows[kind])) {
        const key = `${kind} ${action}`;
        if (!lost.has(key)) newLost++;
        lost.add(key);
      }
    }
    let newOrphans = 0;
    for (const action of done.difference(rows.intent)) {
      if (!orphans.has(action)) newOrphans++;
      orphans.add(action);
    }
    const open = rows.intent.difference(rows.outcome);
    const openHere = [...open].filter((a) => a.startsWith(`${round}-`)).length;
    const committed = rows.intent.size + rows.outcome.size;
    const unacked =
      rows.intent.difference(acked.intent).size +
      rows.outcome.difference(acked.outcome).size;

    if (!run.settings) sum.killedBeforeOpen++;
    else if (run.acks.length === 0 && openHere === 0) {
      sum.killedBeforeFirstIntent++;
    }
    if (openHere > 0) sum.killedWithIntentOpen++;
    if (walBytes > 0) sum.walPresentAtReopen++;
    if (torn) sum.tornEffectLines++;
    if (integrity !== 'ok') sum.integrityFailures++;
    sum.acknowledgedCommits = acked.intent.size + acked.outcome.size;
    sum.committedButNotAcknowledged = unacked;
    sum.effects = done.size;
    sum.outcomesWithoutIntent = rows.outcome.difference(rows.intent).size;
    sum.outcomesWithoutEffect = rows.outcome.difference(done).size;
    sum.intentsWithoutOutcome = open.size;
    sum.lostAcknowledgedCommits = lost.size;
    sum.effectsWithoutIntent = orphans.size;
    write({
      round,
      delayMs,
      opened: Boolean(run.settings),
      acks: run.acks.length,
      walBytes,
      integrity,
      committed,
      lost: newLost,
      orphanEffects: newOrphans,
      open: openHere,
    });
  }
  if (shared) db.close();
  const faults =
    sum.notKilled +
    sum.lostAcknowledgedCommits +
    sum.effectsWithoutIntent +
    sum.integrityFailures +
    sum.tornEffectLines +
    sum.outcomesWithoutIntent +
    sum.outcomesWithoutEffect;
  return { faults, settings, ...sum };
}

async function contention() {
  const PROCESSES = 3;
  const ATTEMPTS = 9000;
  const STEP = 20;
  const CEILING = 120_000;
  const report = {};
  for (const mode of ['locked', 'unlocked']) {
    const file = path.join(dir, `${mode}.db`);
    const db = openLedger(file);
    db.exec(
      'CREATE TABLE lim(total INTEGER NOT NULL); INSERT INTO lim VALUES (0)',
    );
    const next = (child) =>
      new Promise((resolve, reject) => {
        child.once('message', resolve);
        child.once('exit', () => reject(new Error('contender exited early')));
      });
    const args = [file, ATTEMPTS / PROCESSES, STEP, CEILING, mode];
    const workers = Array.from({ length: PROCESSES }, () =>
      start('contender.mjs', args),
    );
    await Promise.all(workers.map(next));
    const results = Promise.all(workers.map(next));
    const closed = workers.map((w) => new Promise((r) => w.once('close', r)));
    for (const worker of workers) worker.send('go');
    const each = await results;
    await Promise.all(closed);
    const total = db.prepare('SELECT total FROM lim').get().total;
    db.close();
    const granted = each.reduce((n, r) => n + r.granted, 0);
    report[mode] = {
      attempts: ATTEMPTS,
      ceiling: CEILING,
      total,
      grantedAmount: granted * STEP,
      granted,
      refused: each.reduce((n, r) => n + r.refused, 0),
      errors: each.map((r) => r.errors),
      overlapMs:
        Math.min(...each.map((r) => r.endedAt)) -
        Math.max(...each.map((r) => r.startedAt)),
      slowestAttemptMs: Math.max(...each.map((r) => r.maxMs)),
      held: total <= CEILING && granted * STEP === total,
    };
    write({ mode, each, ...report[mode] });
  }
  return { faults: report.locked.held ? 0 : 1, ...report };
}

function full() {
  const seen = {};
  let faults = 0;
  let runs = 0;
  for (const cap of [32, 64, 128]) {
    for (const bytes of [10, 100, 500, 1000, 3000, 5000, 9000, 20_000]) {
      runs++;
      const file = path.join(dir, `full-${cap}-${bytes}.db`);
      const db = openLedger(file);
      db.exec(`
        CREATE TABLE records(seq INTEGER PRIMARY KEY, body TEXT NOT NULL);
        CREATE TABLE payloads(seq INTEGER PRIMARY KEY, body TEXT NOT NULL);
        CREATE TABLE lim(total INTEGER NOT NULL);
        INSERT INTO lim VALUES (0);
        PRAGMA max_page_count=${cap};
      `);
      const body = 'x'.repeat(bytes);
      let applied = 0;
      // The limit moves first, so a partly applied transaction would show.
      const attempt = () => {
        let step;
        const run = (name, sql, ...values) => {
          step = name;
          db.prepare(sql).run(...values);
        };
        try {
          run('begin', 'BEGIN IMMEDIATE');
          run('update limit', 'UPDATE lim SET total = total + 1');
          run('insert record', 'INSERT INTO records(body) VALUES (?)', body);
          run('insert payload', 'INSERT INTO payloads(body) VALUES (?)', body);
          run('commit', 'COMMIT');
          applied++;
          return undefined;
        } catch (error) {
          let rollback = 'needed, and worked';
          try {
            db.exec('ROLLBACK');
          } catch (e) {
            rollback = e.message;
          }
          const { code, errcode, message } = error;
          return { step, code, errcode, message, rollback };
        }
      };
      const consistent = (conn) => {
        const n = (sql) => Object.values(conn.prepare(sql).get())[0];
        return (
          n('SELECT total FROM lim') === applied &&
          n('SELECT count(*) FROM records') === applied &&
          n('SELECT count(*) FROM payloads') === applied &&
          n('PRAGMA integrity_check') === 'ok'
        );
      };
      const fresh = () => {
        const other = openLedger(file);
        const ok = consistent(other);
        other.close();
        return ok;
      };

      let error;
      while (!error && applied < 100_000) error = attempt();
      const appliedAtFull = applied;
      const whole = consistent(db) && fresh();
      const stillFull = attempt()?.errcode === 13;
      db.exec('PRAGMA max_page_count=100000');
      let writesAfterRaise = 0;
      while (writesAfterRaise < 10 && !attempt()) writesAfterRaise++;
      db.close();
      const wholeAfterRaise = fresh();
      const ok =
        error?.errcode === 13 &&
        whole &&
        stillFull &&
        writesAfterRaise === 10 &&
        wholeAfterRaise;
      if (!ok) faults++;
      const key = JSON.stringify(error);
      seen[key] = (seen[key] ?? 0) + 1;
      write({
        cap,
        bytes,
        appliedAtFull,
        error,
        whole,
        stillFull,
        writesAfterRaise,
        wholeAfterRaise,
        ok,
      });
    }
  }
  const surfaces = Object.entries(seen).map(([k, times]) => ({
    times,
    ...JSON.parse(k),
  }));
  return { faults, runs, surfaces };
}

const scenarios = {
  kill: () => killRuns({}),
  shared: () => killRuns({ shared: true }),
  control: () => killRuns({ fault: 'early' }),
  contention,
  full,
};
if (!scenarios[scenario]) throw new Error(`unknown scenario: ${scenario}`);
const startedAt = Date.now();
const summary = {
  t: 'summary',
  scenario,
  node: process.version,
  ...(await scenarios[scenario]()),
  seconds: Math.round((Date.now() - startedAt) / 1000),
  childStderr: stderrLines,
};
write(summary);
console.log(JSON.stringify(summary, null, 2));
process.exitCode = summary.faults === 0 ? 0 : 1;
