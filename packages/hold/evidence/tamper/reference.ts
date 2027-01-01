// One trail with records of every kind, written by the ledger itself as the
// successor of another one, and what export and verify of the command say about it or about a changed copy.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Keys } from '../../src/keys.js';
import type { Ledger, LedgerTransaction } from '../../src/ledger/store.js';

/** The parts of the package that are under test. */
export interface Package {
  readonly main: typeof import('../../src/main.js').main;
  readonly createKeys: typeof import('../../src/keys.js').createKeys;
  readonly loadKeys: typeof import('../../src/keys.js').loadKeys;
  readonly createLedger: typeof import('../../src/ledger/store.js').createLedger;
}

/** The same parts out of a directory of compiled sources. */
export async function packageIn(dist: string): Promise<Package> {
  const from = async (path: string) =>
    (await import(pathToFileURL(join(dist, path)).href)) as Package;
  const [{ main }, { createKeys, loadKeys }, { createLedger }] =
    await Promise.all([
      from('main.js'),
      from('keys.js'),
      from('ledger/store.js'),
    ]);
  return { main, createKeys, loadKeys, createLedger };
}

/** The files that a verifier is given, each as its lines. */
export interface Files {
  readonly trail: readonly string[];
  readonly checkpoints?: readonly string[] | undefined;
  readonly payloads?: readonly string[] | undefined;
}

/** What `export` writes, and the checkpoints beside the ledger. */
export interface Export extends Files {
  readonly checkpoints: readonly string[];
  readonly payloads: readonly string[];
}

/** What `verify` printed, as far as it says how the check ended. */
export interface Verdict {
  readonly exitCode: number;
  readonly result: string;
  readonly warnings: readonly string[];
  /** Absent when the trail failed, and so is `payloads`. */
  readonly keyedChain?: string;
  readonly payloads?: string;
}

const CYCLES = 24;
/** The cycle after which the older copy was made. */
const OLDER = 11;
const digest = (digit: string) => digit.repeat(64);
const lines = (text: string) => text.split('\n').slice(0, -1);

export class Reference {
  readonly #package: Package;
  readonly #dir = mkdtempSync(join(tmpdir(), 'mcpose-hold-tamper-'));
  readonly #state = join(this.#dir, 'state');
  /** As exported at the end, with every payload and every checkpoint. */
  whole: Export = { trail: [], checkpoints: [], payloads: [] };
  /** The same trail, as it was earlier. */
  older: Export = this.whole;
  #keys: Keys | undefined;

  private constructor(from: Package) {
    this.#package = from;
  }

  static async write(from: Package): Promise<Reference> {
    const reference = new Reference(from);
    await reference.#write();
    return reference;
  }

  async #write(): Promise<void> {
    const { createKeys, loadKeys, createLedger } = this.#package;
    createKeys(this.#state);
    this.#keys = loadKeys({ stateDir: this.#state, env: {} });
    let now = Date.parse('2027-01-18T10:00:00.000Z');
    const ledger = createLedger({
      stateDir: this.#state,
      keys: this.#keys,
      now: () => (now += 1_000),
      reserveBytes: 0,
      // As after a rotation, with one call in doubt that came along.
      previous: {
        ledger: '5'.repeat(32),
        seq: 41,
        h: digest('d'),
        operator: 'os:dana',
        reason: 'disk error',
        limits: 'exhausted',
        complete: true,
        carried: 1,
        repeats: 'ask',
      },
    });
    try {
      ledger.transaction((tx) =>
        tx.append({
          kind: 'carried',
          mode: 'enforce',
          actionId: 'a-0-carried',
          identity: { iss: 'local', sub: 'ops-agent' },
          upstream: 'infra',
          tool: 'volume_delete',
          effect: 'change',
          policyDigest: digest('b'),
          definitionDigest: digest('c'),
          since: '2027-01-18T09:00:00.000Z',
          detail: 'timeout',
        }),
      );
      for (let cycle = 1; cycle <= CYCLES; cycle++) {
        writeCycle(ledger, cycle);
        if (cycle === OLDER) this.older = await this.#export('older');
      }
      this.whole = await this.#export('whole');
    } finally {
      ledger.close();
    }
  }

  async #export(name: string): Promise<Export> {
    const payloads = join(this.#dir, `${name}.payloads.jsonl`);
    const args = ['export', '--state', this.#state];
    const plain = await this.#run(...args);
    const { exitCode, stdout, stderr } = await this.#run(
      ...args,
      '--with-payloads',
      payloads,
    );
    // The payloads are beside the trail and change nothing in it.
    if (exitCode !== 0 || stdout !== plain.stdout) {
      throw new Error(`the export failed: ${stderr}`);
    }
    return {
      trail: lines(stdout),
      checkpoints: lines(
        readFileSync(join(this.#state, 'checkpoints.jsonl'), 'utf8'),
      ),
      payloads: lines(readFileSync(payloads, 'utf8')),
    };
  }

  /** A seal by the operator, who holds the signing key. */
  seal(payload: string): string {
    return this.#keys!.seal(payload);
  }

  /** Runs `verify` on files, as somebody with the public key does. */
  async verify(
    files: Files | { readonly trail: Buffer; readonly checkpoints: Buffer },
    { withSecret = false } = {},
  ): Promise<Verdict> {
    const args = ['--public-key', join(this.#state, 'keys', 'signing.pub')];
    if (withSecret) {
      args.push('--secret-file', join(this.#state, 'keys', 'secret.key'));
    }
    const write = (name: string, content: readonly string[] | Buffer) => {
      const path = join(this.#dir, `${name}.jsonl`);
      const isBytes = Buffer.isBuffer(content);
      writeFileSync(
        path,
        isBytes ? content : content.map((l) => `${l}\n`).join(''),
      );
      return path;
    };
    const trail = write('trail', files.trail);
    if (files.checkpoints) {
      args.push('--checkpoints', write('checkpoints', files.checkpoints));
    }
    if ('payloads' in files && files.payloads) {
      args.push('--payloads', write('payloads', files.payloads));
    }
    const { exitCode, stdout } = await this.#run('verify', trail, ...args);

    const rows = lines(stdout).map((line) => ({
      name: line.slice(0, 13).trimEnd(),
      text: line.slice(13),
    }));
    const texts = (name: string) =>
      rows.filter((row) => row.name === name).map(({ text }) => text);
    const [keyedChain] = texts('keyed chain');
    const [payloads] = texts('payloads');
    return {
      exitCode,
      result: texts('result').join('\n'),
      warnings: texts('warning'),
      ...(keyedChain !== undefined && { keyedChain }),
      ...(payloads !== undefined && { payloads }),
    };
  }

  async #run(...args: string[]) {
    let stdout = '';
    let stderr = '';
    const exitCode = await this.#package.main(
      args,
      {
        stdout: (text) => (stdout += text),
        stderr: (text) => (stderr += text),
      },
      {},
    );
    return { exitCode, stdout, stderr };
  }

  remove(): void {
    rmSync(this.#dir, { recursive: true, force: true });
  }
}

/** Two held calls and two others, with a record of every kind but genesis. */
function writeCycle(ledger: Ledger, cycle: number): void {
  const id = (name: string) => `a-${cycle}-${name}`;
  const onCall = (name: string) => ({
    mode: 'enforce' as const,
    actionId: id(name),
    identity: { iss: 'local', sub: 'ops-agent' },
    upstream: 'infra',
    tool: 'volume_delete',
  });
  const onAction = { mode: 'enforce', actionId: id('held') } as const;
  const args = (tx: LedgerTransaction, name: string) => ({
    argumentsCommitment: tx.putPayload(id(name), 'arguments', {
      id: `vol-${cycle}`,
      size: cycle,
    }),
  });
  const hold = (tx: LedgerTransaction, name: string) =>
    tx.append({
      kind: 'hold',
      ...onCall(name),
      holdId: `H-${cycle}-${name}`,
      effect: 'change',
      authorizationDigest: digest('a'),
      ruleId: 'tools.volume_delete',
      reason: 'the rule for this tool says ask',
      policyDigest: digest('b'),
      definitionDigest: digest('c'),
      expiresAt: '2027-01-18T12:00:00.000Z',
      ...args(tx, name),
      summaryCommitment: tx.putPayload(id(name), 'summary', 'HOLD'),
      rendererVersion: '1',
    });

  ledger.transaction((tx) => {
    tx.append({
      kind: 'policy',
      policyDigest: digest('b'),
      activatedBy: 'os:dana',
    });
    tx.append({
      kind: 'start',
      mode: 'enforce',
      writer: 'w-1',
      packageVersion: '0.0.0',
      upstream: 'infra',
    });
  });
  ledger.transaction((tx) => {
    tx.append({
      kind: 'read',
      ...onCall('read'),
      result: 'ok',
      ...args(tx, 'read'),
      resultCommitment: tx.putPayload(id('read'), 'result', { ok: true }),
    });
    tx.append({
      kind: 'refusal',
      ...onCall('refused'),
      ruleId: 'tools.volume_delete',
      reason: 'policy',
      policyDigest: digest('b'),
      ...args(tx, 'refused'),
    });
  });
  ledger.transaction((tx) => hold(tx, 'held'));
  ledger.transaction((tx) => {
    tx.append({
      kind: 'approval',
      ...onAction,
      holdId: `H-${cycle}-held`,
      decision: 'approve',
      approver: 'dana',
      channel: 'separate-principal',
    });
    tx.append({
      kind: 'intent',
      ...onCall('held'),
      leg: 0,
      effect: 'change',
      decision: 'ask',
      ruleId: 'tools.volume_delete',
      policyDigest: digest('b'),
      definitionDigest: digest('c'),
      stopEpoch: 0,
      holdId: `H-${cycle}-held`,
      authorizationDigest: digest('a'),
      limitIds: ['deletes'],
      deadline: '2027-01-18T12:00:00.000Z',
      writer: 'w-1',
      ...args(tx, 'held'),
    });
  });
  ledger.transaction((tx) =>
    tx.append({
      kind: 'outcome',
      ...onAction,
      leg: 0,
      outcome: 'unknown',
      detail: 'reported-error',
      settledBy: 'w-1',
      resultCommitment: tx.putPayload(id('held'), 'result', { ok: false }),
    }),
  );
  ledger.transaction((tx) => {
    tx.append({
      kind: 'resolution',
      ...onAction,
      to: 'failed',
      by: 'os:dana',
      noteCommitment: tx.putPayload(id('held'), 'note', 'looked at it'),
    });
    tx.append({
      kind: 'late-answer',
      ...onAction,
      observed: 'succeeded',
      resultCommitment: tx.putPayload(id('held'), 'late-result', { ok: true }),
    });
    tx.append({
      kind: 'conflict',
      ...onAction,
      resolution: 'failed',
      observed: 'succeeded',
      reservationRestored: true,
    });
  });
  ledger.transaction((tx) => {
    hold(tx, 'voided');
    tx.append({
      kind: 'void',
      mode: 'enforce',
      actionId: id('voided'),
      holdId: `H-${cycle}-voided`,
      cause: 'expired',
    });
  });
}
