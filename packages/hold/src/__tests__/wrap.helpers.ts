import { type ChildProcess, spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, type ClientOptions } from '@modelcontextprotocol/client';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { afterAll, afterEach, beforeAll, vi } from 'vitest';
import {
  type Faults,
  readEffects,
  writeFaults,
} from '../../evidence/upstream/files.js';
import { answerHold } from '../approval/answer.js';
import { openUnknowns, resolveUnknown } from '../engine/resolve.js';
import type { Keys } from '../keys.js';
import { createLedger, type Ledger, openLedger } from '../ledger/store.js';
import { activatePolicy } from '../policy/activate.js';
import { loadPolicy, parsePolicy } from '../policy/load.js';
import type { Policy } from '../policy/schema.js';
import { type TrailReport, verifyTrail } from '../verify.js';
import { compileSources, digestShown, newKeys } from './ledger.helpers.js';
import type { Logged } from './scripted-upstream.js';

const PACKAGE = join(import.meta.dirname, '..', '..');
const NODE = [
  process.execPath,
  '--experimental-strip-types',
  '--disable-warning=ExperimentalWarning',
];

/** The two servers that a test can wrap, as commands. */
export const COUNTING = [...NODE, join(PACKAGE, 'evidence/upstream/server.ts')];
export const SCRIPTED = [
  ...NODE,
  join(import.meta.dirname, 'scripted-upstream.ts'),
];

/**
 * The command as it is shipped, except that it takes a fault to inject around
 * the send. The shipped command has no such switch.
 */
const FAULTY = `
import { readFileSync } from 'node:fs';
import { loadKeys } from './dist/keys.js';
import { openLedger } from './dist/ledger/store.js';
import { connectUpstream } from './dist/mcp/upstream.js';
import { runWrapper } from './dist/mcp/wrapper.js';
import { loadPolicy } from './dist/policy/load.js';

const [stateDir, fault, ...server] = process.argv.slice(2);
const { CLOCK_FILE } = process.env;
if (fault === 'wrong-clock') {
  // The file says how far the clock of this machine is off, in milliseconds.
  const right = Date.now;
  Date.now = () => right() + Number(readFileSync(CLOCK_FILE, 'utf8'));
}
const diagnose = (text) => process.stderr.write(text + '\\n');
const die = () => process.kill(process.pid, 'SIGKILL');
const keys = loadKeys({ stateDir, env: {} });
const ledger = openLedger({ stateDir, keys });
const { transaction } = ledger;
if (fault === 'pause-after-commit') {
  // Stops the whole process, until the test lets it go on.
  ledger.transaction = (fn) => {
    const committed = () =>
      ledger.get("SELECT count(*) AS n FROM actions WHERE state = 'committed'").n;
    const before = committed();
    const result = transaction.call(ledger, fn);
    if (committed() > before) process.kill(process.pid, 'SIGSTOP');
    return result;
  };
}
await runWrapper({
  policy: loadPolicy(stateDir),
  reload: () => loadPolicy(stateDir),
  ledger,
  keys,
  stopping: new AbortController().signal,
  diagnose,
  async connect() {
    const upstream = await connectUpstream(server, process.env, diagnose);
    const { call } = upstream;
    upstream.call = async (...args) => {
      if (fault === 'die-before-send') die();
      if (fault === 'close-before-send') await upstream.close();
      const observation = await call(...args);
      if (fault === 'die-after-answer') die();
      return observation;
    };
    return upstream;
  },
});
`;

type Fault =
  | 'die-before-send'
  | 'close-before-send'
  | 'die-after-answer'
  | 'pause-after-commit'
  /** Goes by the clock that `setClock` sets. */
  | 'wrong-clock';

/** Compiles the sources, so that the processes of a test run plain Node.js. */
function buildCommand(): { root: string; remove: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'mcpose-hold-build-'));
  compileSources(join(root, 'dist'));
  copyFileSync(join(PACKAGE, 'package.json'), join(root, 'package.json'));
  symlinkSync(join(PACKAGE, 'node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, 'faulty.js'), FAULTY);
  return { root, remove: () => rmSync(root, { recursive: true, force: true }) };
}

const DEFAULT_TOOLS: Policy['tools'] = {
  volume_list: { effect: 'read', decision: 'allow' },
  volume_delete: { effect: 'change', decision: 'ask' },
  volume_restore: { effect: 'change', decision: 'deny' },
  lookup: { effect: 'read', decision: 'allow' },
};

/** A running wrapper, with its streams in the hands of the test. */
interface Running {
  child: ChildProcess;
  /** The exit code, or the signal that ended it. */
  exited: Promise<number | NodeJS.Signals | null>;
  stderr: () => string;
}

/** One state directory with an active policy, and the processes that use it. */
class Bench {
  readonly dir = mkdtempSync(join(tmpdir(), 'mcpose-hold-wrap-'));
  readonly effectsFile = join(this.dir, 'effects.jsonl');
  readonly controlFile = join(this.dir, 'control.json');
  readonly logFile = join(this.dir, 'log.jsonl');
  readonly clockFile = join(this.dir, 'clock');
  readonly keys: Keys;
  readonly env: Record<string, string>;
  readonly #root: string;
  readonly #children: ChildProcess[] = [];

  constructor(root: string, policy: Partial<Policy> = {}) {
    this.#root = root;
    this.env = {
      ...(process.env as Record<string, string>),
      EFFECTS_FILE: this.effectsFile,
      CONTROL_FILE: this.controlFile,
      LOG_FILE: this.logFile,
      CLOCK_FILE: this.clockFile,
      LEDGER_FILE: join(this.dir, 'ledger.db'),
    };
    this.keys = newKeys(this.dir);
    createLedger({ stateDir: this.dir, keys: this.keys }).close();
    this.activate(policy);
  }

  /** Writes the policy file and makes it the active one. */
  activate(policy: Partial<Policy>): void {
    const text = this.writePolicy(policy);
    this.withLedger((ledger) =>
      activatePolicy(parsePolicy(text), ledger, 'os:test'),
    );
  }

  writePolicy(policy: Partial<Policy>): string {
    const text = JSON.stringify({
      version: 1,
      mode: 'observe',
      identity: 'ops-agent',
      upstream: 'infra',
      tools: DEFAULT_TOOLS,
      ...policy,
    });
    writeFileSync(join(this.dir, 'policy.json'), text);
    return text;
  }

  /** The command line that a client is configured with. */
  command(
    upstream = COUNTING,
    fault?: Fault,
  ): { command: string; args: string[]; env: Record<string, string> } {
    const own = fault
      ? [join(this.#root, 'faulty.js'), this.dir, fault]
      : [join(this.#root, 'dist/cli.js'), 'wrap', '--state', this.dir];
    // Options in place of a command name a server that runs already.
    const isCommand = !upstream[0]?.startsWith('--');
    return {
      command: process.execPath,
      args: [...own, ...(isCommand && !fault ? ['--'] : []), ...upstream],
      env: this.env,
    };
  }

  start(upstream = COUNTING, fault?: Fault): Running {
    const { command, args, env } = this.command(upstream, fault);
    const child = spawn(command, args, { env, stdio: 'pipe' });
    this.#children.push(child);
    let stderr = '';
    child.stderr.on('data', (text) => (stderr += String(text)));
    return {
      child,
      exited: new Promise((resolve) =>
        child.once('close', (code, signal) => resolve(signal ?? code)),
      ),
      stderr: () => stderr,
    };
  }

  /** Connects a client to a wrapper that `start` started. */
  async connect(
    { child }: Running,
    options: ClientOptions = {},
  ): Promise<Client> {
    const client = new Client({ name: 'client', version: '0.0.0' }, options);
    // The two ends of a stdio connection read and write alike.
    await client.connect(new StdioServerTransport(child.stdout!, child.stdin!));
    return client;
  }

  async open(upstream = COUNTING, fault?: Fault, options?: ClientOptions) {
    const wrapper = this.start(upstream, fault);
    return { ...wrapper, client: await this.connect(wrapper, options) };
  }

  /** Runs one command to its end, as a person would in a terminal. */
  async run(
    args: string[],
    cwd = this.dir,
    /** What the person types, and when. Without it there is no input. */
    input?: string | Promise<string>,
  ) {
    const child = spawn(
      process.execPath,
      [join(this.#root, 'dist/cli.js'), ...args],
      { cwd, env: this.env, stdio: 'pipe' },
    );
    this.#children.push(child);
    // A command that ends without reading its input closes the pipe.
    child.stdin.on('error', () => {});
    void Promise.resolve(input).then((text) => child.stdin.end(text ?? ''));
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (text) => (stdout += String(text)));
    child.stderr.on('data', (text) => (stderr += String(text)));
    const code = await new Promise((resolve) => child.once('close', resolve));
    return { code, stdout, stderr };
  }

  /** Starts a command that runs until it is stopped. */
  background(args: string[]) {
    const child = spawn(
      process.execPath,
      [join(this.#root, 'dist/cli.js'), ...args, '--state', this.dir],
      { cwd: this.dir, env: this.env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    this.#children.push(child);
    let said = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (text) => (said += String(text)));
    }
    const exited = new Promise<number | NodeJS.Signals | null>((resolve) =>
      child.once('close', (code, signal) => resolve(signal ?? code)),
    );
    return { child, exited, said: () => said };
  }

  /** Sets the clock of the wrappers with the fault `wrong-clock`. */
  setClock(offsetMs: number): void {
    writeFileSync(`${this.clockFile}.tmp`, String(offsetMs));
    renameSync(`${this.clockFile}.tmp`, this.clockFile);
  }

  setFaults(faults: Faults): void {
    writeFaults(this.controlFile, faults);
  }

  /** What the counting upstream executed, by its own account. */
  effects() {
    return readEffects(this.effectsFile).lines;
  }

  /** What the scripted upstream received. */
  log(): Logged[] {
    if (!existsSync(this.logFile)) return [];
    return readFileSync(this.logFile, 'utf8')
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line) as Logged);
  }

  /** Answers a hold as an approver of the active policy does. */
  answer(
    holdId: string,
    decision: 'approve' | 'deny' = 'approve',
  ): ReturnType<typeof answerHold> {
    const approver = { channel: 'separate-principal', id: 'dana' } as const;
    const policy = loadPolicy(this.dir);
    return this.withLedger((ledger) =>
      answerHold(ledger, policy, {
        holdId,
        decision,
        approver,
        authorizationDigest: digestShown(ledger, holdId),
      }),
    );
  }

  /** Says about every unknown outcome that the call took effect. */
  resolveAll(): void {
    this.withLedger((ledger) => {
      for (const { actionId } of openUnknowns(ledger, Date.now())) {
        resolveUnknown(
          ledger,
          { actionId, to: 'succeeded', note: 'test', by: 'os:test' },
          { settleAfterMs: 0, now: Date.now() },
        );
      }
    });
  }

  pendingHolds(): string[] {
    return this.withLedger((ledger) =>
      ledger
        .all("SELECT hold_id FROM holds WHERE state = 'pending'")
        .map((row) => row['hold_id'] as string),
    );
  }

  withLedger<T>(use: (ledger: Ledger) => T): T {
    const ledger = openLedger({ stateDir: this.dir, keys: this.keys });
    try {
      return use(ledger);
    } finally {
      ledger.close();
    }
  }

  /** The bodies of the records of these kinds, in order. */
  records(...kinds: string[]): Record<string, unknown>[] {
    return this.withLedger((ledger) =>
      [...ledger.read()]
        .map(({ body }) => body)
        .filter(({ kind }) => kinds.includes(kind as string)),
    );
  }

  /** Verifies the trail as an outsider would, and returns what it says. */
  async verify(): Promise<TrailReport> {
    const records = this.withLedger((ledger) => [...ledger.read()]);
    const result = await verifyTrail(records, {
      publicKey: this.keys.publicKey,
    });
    if (!result.ok) throw new Error(result.failure.message);
    return result.report;
  }

  /** Ends the wrappers, and fails when a process of this test outlives them. */
  async close(): Promise<void> {
    for (const child of this.#children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    const left = await this.#processesLeft();
    for (const pid of left) process.kill(pid, 'SIGKILL');
    rmSync(this.dir, { recursive: true, force: true });
    if (left.length > 0) throw new Error(`${left.length} orphan processes`);
  }

  /** Every process of a test has its directory in the environment. */
  async #processesLeft(): Promise<number[]> {
    if (process.platform !== 'linux') return [];
    const find = () =>
      readdirSync('/proc')
        .filter((name) => /^\d+$/.test(name))
        .filter((pid) => {
          try {
            return readFileSync(`/proc/${pid}/environ`, 'utf8').includes(
              this.effectsFile,
            );
          } catch {
            return false; // Gone already, or not ours.
          }
        })
        .map(Number);
    for (let i = 0; i < 100; i++) {
      if (find().length === 0) return [];
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return find();
  }
}

/**
 * Compiles the command for a test file and returns a function that sets up a
 * bench. Every bench is closed after its test.
 */
export function useBenches(): (policy?: Partial<Policy>) => Bench {
  // Every such test starts several processes, which is slow on a busy machine.
  vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });
  let build: ReturnType<typeof buildCommand>;
  let benches: Bench[] = [];
  beforeAll(() => {
    build = buildCommand();
  });
  afterAll(() => build.remove());
  afterEach(async () => {
    const done = benches;
    benches = [];
    for (const bench of done) await bench.close();
  });
  return (policy) => {
    const bench = new Bench(build.root, policy);
    benches.push(bench);
    return bench;
  };
}

/** The parameters of a tool call. */
export const calling = (name: string, args?: object) => ({
  name,
  ...(args && { arguments: args as Record<string, unknown> }),
});

/** The text of a tool result. */
export function textOf(result: object): string {
  const { content } = result as { content: { text?: string }[] };
  return content.map(({ text }) => text ?? '').join('\n');
}
