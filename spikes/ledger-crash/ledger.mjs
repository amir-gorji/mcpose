// Shared by every script here: how a connection to the ledger is opened.
import { DatabaseSync } from 'node:sqlite';

/** WAL, synchronous=FULL and a 5 second busy timeout. */
export function openLedger(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA synchronous=FULL');
  return db;
}

/** The settings that are really in force on a connection. */
export function pragmas(db) {
  const read = (name) => Object.values(db.prepare(`PRAGMA ${name}`).get())[0];
  return {
    journal_mode: read('journal_mode'),
    synchronous: read('synchronous'),
    busy_timeout: read('busy_timeout'),
    wal_autocheckpoint: read('wal_autocheckpoint'),
    page_size: read('page_size'),
  };
}
