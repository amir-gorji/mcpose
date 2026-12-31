import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Keys } from '../keys.js';
import * as store from '../ledger/store.js';
import { main } from '../main.js';
import { assertActive } from '../policy/activate.js';
import { parsePolicy, policyDigest } from '../policy/load.js';
import { stateDirectory } from '../state-dir.js';
import { checkTrail, newKeys } from './ledger.helpers.js';
import { changed, designPolicy } from './policy.helpers.js';

vi.mock('../ledger/store.js', { spy: true });

let stateDir: string;
let keys: Keys;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'mcpose-hold-activate-'));
  keys = newKeys(stateDir);
  store.createLedger({ stateDir, keys }).close();
  writePolicy(designPolicy);
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

const writePolicy = (text: string) =>
  writeFileSync(join(stateDir, 'policy.json'), text);
const digest = (text: string) => policyDigest(parsePolicy(text));

async function run(...args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await main([...args, '--state', stateDir], {
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
  });
  return { code, stdout, stderr };
}

function withLedger<T>(use: (ledger: store.Ledger) => T): T {
  const ledger = store.openLedger({ stateDir, keys });
  try {
    return use(ledger);
  } finally {
    ledger.close();
  }
}

/** The bodies after the genesis record, without the fields of every record. */
const trail = () =>
  withLedger((ledger) => {
    checkTrail(ledger.read(), keys.publicKey, keys.subkey('chain'));
    return [...ledger.read(1)].map(({ body }) => {
      const { v: _v, seq: _s, at: _a, ledger: _l, ...fields } = body;
      return fields;
    });
  });

const openHold = (id: string, state: string, mode = 'enforce') =>
  withLedger((ledger) =>
    ledger.transaction((tx) => {
      tx.run(
        `INSERT INTO actions (action_id, state, mode, effect, upstream, tool,
           iss, sub, intent_key, policy_digest, definition_digest, created_at)
         VALUES (?, 'held', ?, 'change', 'infra', 't', 'local', 'a', 'k', 'p', 'd', 0)`,
        `a-${id}`,
        mode,
      );
      tx.run(
        `INSERT INTO holds (hold_id, action_id, state, authorization_digest,
           rule_id, reason, opened_at, expires_at)
         VALUES (?, ?, ?, 'z', 'tools.t', 'r', 0, 9000000000000000)`,
        `H-${id}`,
        `a-${id}`,
        state,
      );
    }),
  );

describe('policy activate', () => {
  it('records the policy and makes it the active one', async () => {
    const result = await run('policy', 'activate');
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain(digest(designPolicy));
    expect(trail()).toEqual([
      {
        kind: 'policy',
        policyDigest: digest(designPolicy),
        activatedBy: `os:${userInfo().username}`,
      },
    ]);
    withLedger((ledger) => {
      const policy = parsePolicy(designPolicy);
      expect(() => assertActive(policy, ledger)).not.toThrow();
    });
  });

  it('names the previous policy on the next activation', async () => {
    await run('policy', 'activate');
    const next = changed(['tools', 'volume_delete', 'decision'], 'deny');
    writePolicy(next);
    await run('policy', 'activate');
    expect(trail().slice(1)).toEqual([
      expect.objectContaining({
        kind: 'policy',
        policyDigest: digest(next),
        previousPolicyDigest: digest(designPolicy),
      }),
    ]);
  });

  it('voids every pending hold and no other, in one commit', async () => {
    openHold('1', 'pending');
    openHold('2', 'approved');
    openHold('3', 'pending', 'observe');
    openHold('4', 'consumed');
    expect((await run('policy', 'activate')).stdout).toContain(
      'holds voided: 2',
    );

    const voided = (id: string, mode: string) => ({
      kind: 'void',
      mode,
      actionId: `a-${id}`,
      holdId: `H-${id}`,
      cause: 'policy-changed',
    });
    expect(trail().slice(1)).toEqual([
      voided('1', 'enforce'),
      voided('3', 'observe'),
    ]);
    withLedger((ledger) => {
      expect(
        ledger.all(
          `SELECT h.state AS hold, a.state AS action, a.settled_at > 0 AS settled
             FROM holds h JOIN actions a USING (action_id) ORDER BY hold_id`,
        ),
      ).toEqual([
        { hold: 'voided', action: 'voided', settled: 1 },
        { hold: 'approved', action: 'held', settled: null },
        { hold: 'voided', action: 'voided', settled: 1 },
        { hold: 'consumed', action: 'held', settled: null },
      ]);
      const sealed = [...ledger.read(1)].filter(({ seal }) => seal);
      expect(sealed.map(({ seq }) => seq)).toEqual([3]);
    });
  });

  it('writes nothing with --check, and needs no ledger for it', async () => {
    openHold('1', 'pending');
    const { code, stdout } = await run('policy', 'activate', '--check');
    expect(code).toBe(0);
    expect(stdout).toContain('nothing was activated');
    expect(trail()).toEqual([]);

    rmSync(join(stateDir, 'ledger.db'));
    expect((await run('policy', 'activate', '--check')).code).toBe(0);
    expect(existsSync(join(stateDir, 'ledger.db'))).toBe(false);
  });

  it.each([[[]], [['--check']]])(
    'exits with 2 on a policy that does not load, with the flags %j',
    async (flags) => {
      writePolicy(changed(['defaults', 'undeclared'], 'allow'));
      const { code, stdout, stderr } = await run(
        'policy',
        'activate',
        ...flags,
      );
      expect(code).toBe(2);
      expect(stdout).toBe('');
      expect(stderr).toContain('/defaults/undeclared');
      expect(stderr).not.toContain('Usage');
      expect(trail()).toEqual([]);
    },
  );

  it.each([
    [['policy']],
    [['policy', 'show']],
    [['policy', 'activate', 'x']],
    [['policy', 'activate', '--force']],
  ])('exits with 2 and the usage for %j', async (args) => {
    const { code, stderr } = await run(...args);
    expect(code).toBe(2);
    expect(stderr).toContain('Usage: mcpose-hold');
  });

  it('exits with 1 without a ledger, and with 2 without keys', async () => {
    rmSync(join(stateDir, 'ledger.db'));
    const { code, stderr } = await run('policy', 'activate');
    expect(code).toBe(1);
    expect(stderr).toContain('there is no ledger');
    rmSync(join(stateDir, 'keys'), { recursive: true });
    expect((await run('policy', 'activate')).code).toBe(2);
  });

  it('exits with 70 when the ledger fails', async () => {
    vi.mocked(store.openLedger).mockImplementationOnce(() => {
      throw new store.LedgerFatal('the disk is gone');
    });
    expect(await run('policy', 'activate')).toEqual({
      code: 70,
      stdout: '',
      stderr: 'mcpose-hold: the disk is gone\n',
    });
  });

  it('does not hide an error that it does not know', async () => {
    vi.mocked(store.openLedger).mockImplementationOnce(() => {
      throw new RangeError('a bug');
    });
    await expect(run('policy', 'activate')).rejects.toThrow(RangeError);
  });
});

describe('assertActive', () => {
  it('refuses when no policy is active, or another one', async () => {
    withLedger((ledger) => {
      expect(() => assertActive(parsePolicy(designPolicy), ledger)).toThrow(
        /no policy is active.*policy activate/,
      );
    });
    await run('policy', 'activate');
    const other = parsePolicy(changed(['mode'], 'observe'));
    withLedger((ledger) => {
      expect(() => assertActive(other, ledger)).toThrow(
        /the active policy has.*policy activate/,
      );
    });
  });
});

describe('the state directory', () => {
  it.each([
    ['/a', { XDG_STATE_HOME: '/x' }, /^\/a$/],
    [undefined, { XDG_STATE_HOME: '/x' }, /^\/x\/mcpose-hold$/],
    [undefined, { XDG_STATE_HOME: 'x' }, /^\/.*\.local\/state\/mcpose-hold$/],
    [undefined, {}, /^\/.*\.local\/state\/mcpose-hold$/],
  ])('for --state %s and %j', (option, env, expected) => {
    expect(stateDirectory(option, env)).toMatch(expected);
  });
});
