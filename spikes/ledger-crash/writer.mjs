// The process that gets killed. Forked by harness.mjs, never run by hand.
// argv: <database> <effects file> <round> <wal_autocheckpoint or 0> <fault>
//
// Loop: commit an intent, acknowledge it, perform a flushed effect, commit the
// outcome, acknowledge it. fault=early acknowledges and performs the effect
// BEFORE the intent is committed. It exists to prove the harness sees a fault.
import { fsyncSync, openSync, writeSync } from 'node:fs';
import { openLedger, pragmas } from './ledger.mjs';

const [, , path, effectsPath, round, checkpointPages, fault] = process.argv;
const tell = (message) => new Promise((done) => process.send(message, done));
const body = 'x'.repeat(500);

// The kill timer starts at this message, so kills also land in open and recovery.
await tell({ t: 'opening' });

const db = openLedger(path);
if (Number(checkpointPages) > 0) {
  db.exec(`PRAGMA wal_autocheckpoint=${Number(checkpointPages)}`);
}
const insert = db.prepare(
  'INSERT INTO records(kind, action, body) VALUES (?, ?, ?)',
);
const effects = openSync(effectsPath, 'a');
await tell({ t: 'open', pragmas: pragmas(db) });

function commit(kind, action) {
  db.exec('BEGIN IMMEDIATE');
  insert.run(kind, action, body);
  db.exec('COMMIT');
}
function effect(action) {
  writeSync(effects, `${action}\n`);
  fsyncSync(effects);
}

for (let n = 0; ; n++) {
  const action = `${round}-${n}`;
  if (fault === 'early') {
    await tell({ t: 'ack', kind: 'intent', action });
    effect(action);
    commit('intent', action);
  } else {
    commit('intent', action);
    await tell({ t: 'ack', kind: 'intent', action });
    effect(action);
  }
  commit('outcome', action);
  await tell({ t: 'ack', kind: 'outcome', action });
}
