// One of three processes that spend from one limit row. Forked by harness.mjs.
// argv: <database> <attempts> <step> <ceiling> <locked|unlocked>
//
// unlocked runs the same read, check and update with no transaction around it.
// It exists to prove the harness sees a broken limit.
import { openLedger } from './ledger.mjs';

const [, , path, attempts, step, ceiling, mode] = process.argv;
const locked = mode === 'locked';
const db = openLedger(path);
const read = db.prepare('SELECT total FROM lim');
const update = db.prepare('UPDATE lim SET total = ?');
const result = { granted: 0, refused: 0, errors: {}, highestSeen: 0 };
let maxMs = 0;

const go = new Promise((done) => process.once('message', done));
process.send('up');
await go;

const startedAt = Date.now();
for (let i = 0; i < Number(attempts); i++) {
  const t = performance.now();
  try {
    if (locked) db.exec('BEGIN IMMEDIATE');
    const { total } = read.get();
    const next = total + Number(step);
    const allowed = next <= Number(ceiling);
    if (allowed) update.run(next);
    if (locked) db.exec('COMMIT');
    if (allowed) result.granted++;
    else result.refused++;
    result.highestSeen = Math.max(result.highestSeen, total);
  } catch (error) {
    const key = `${error.errcode}: ${error.message}`;
    result.errors[key] = (result.errors[key] ?? 0) + 1;
    try {
      db.exec('ROLLBACK');
    } catch {
      // No transaction was open.
    }
  }
  maxMs = Math.max(maxMs, performance.now() - t);
}
db.close();
process.send(
  { ...result, maxMs: Math.round(maxMs), startedAt, endedAt: Date.now() },
  () => process.disconnect(),
);
