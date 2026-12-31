import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { syncDirectory } from '../directory.js';
import type { Keys } from '../keys.js';
import { createLedger, LedgerError, openLedger } from '../ledger/store.js';
import { newKeys } from './ledger.helpers.js';

vi.mock('../directory.js', { spy: true });

let stateDir: string;
let keys: Keys;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'mcpose-hold-directory-'));
  keys = newKeys(stateDir);
  vi.mocked(syncDirectory).mockClear();
});
afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

it('a new ledger is not returned before its directory is flushed', () => {
  vi.mocked(syncDirectory).mockImplementationOnce((path) => {
    expect(path).toBe(stateDir);
    // The files and the genesis record are there by now.
    const ledger = openLedger({ stateDir, keys });
    expect([...ledger.read()]).toHaveLength(1);
    ledger.close();
  });
  createLedger({ stateDir, keys }).close();
  expect(syncDirectory).toHaveBeenCalledOnce();
});

it('a ledger whose directory cannot be flushed is reported', () => {
  vi.mocked(syncDirectory).mockImplementationOnce(() => {
    throw new Error('EIO');
  });
  expect(() => createLedger({ stateDir, keys })).toThrow(LedgerError);
});
