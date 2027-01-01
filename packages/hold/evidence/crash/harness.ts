// Kills the wrapper, or its upstream, in the middle of a held and approved
// call, starts the shipped command again after the deadline, and lets the
// client call again. check.ts says what must hold then.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import type { Judged } from '../scorecard.ts';
import { readEffects, writeFaults } from '../upstream/files.ts';
import { approveAsDana } from './approve.ts';
import {
  EXPECTED,
  type Observed,
  problemsOf,
  reachedIn,
  type Reply,
  type Snapshot,
} from './check.ts';
import { type Point, POINTS, UPSTREAM_POINTS } from './faults.ts';

const NODE = [
  process.execPath,
  '--experimental-strip-types',
  '--disable-warning=ExperimentalWarning',
];
const ENTRY = join(import.meta.dirname, 'entry.ts');
const SERVER = join(import.meta.dirname, '..', 'upstream', 'server.ts');
/** It leaves its process id, and that stays the same. */
const UPSTREAM = [
  'sh',
  ...['-c', 'echo $$ > "$UPSTREAM_PID_FILE"; exec "$@"', 'sh'],
  ...[...NODE, SERVER],
];
const CLOCK = pathToFileURL(join(import.meta.dirname, '..', 'clock.mjs')).href;

/** Past the deadline of a call, and inside the lifetime of an approval. */
const AFTER_DEADLINE_MS = 130_000;
const BUDGET_MS = 90_000;
const CALL = { name: 'volume_delete', arguments: { id: 'vol-1' } };
const POLICY = {
  version: 1,
  mode: 'enforce',
  identity: 'agent',
  upstream: 'counting-upstream',
  defaults: { holdWait: '0s' },
  tools: { volume_delete: { effect: 'change', decision: 'ask' } },
  approvers: {
    // Nobody uses the token: the answers are given beside the endpoint.
    dana: { tokenSha256: createHash('sha256').update('dana').digest('hex') },
  },
};

/** At a named point, after a delay from one of the two calls, or never. */
type Kill =
  | { readonly at: Point }
  | { readonly duringCall: 1 | 2; readonly afterMs: number }
  | 'never';

export interface RunResult {
  readonly kill: Kill;
  readonly problems: readonly string[];
  /** How many calls ended with an unknown outcome. */
  readonly unknown: number;
  /** How many effects there were before the client called again. */
  readonly effects: number;
  /** How long the two calls took, for the choice of a random delay. */
  readonly callMs: readonly number[];
}

/** One run, with a state directory and processes of its own. */
async function crashRun(dist: string, kill: Kill): Promise<RunResult> {
  const run = new Run(dist, kill);
  const over = new AbortController();
  const played = run.play();
  // It is heard below only while it runs in time.
  played.catch(() => {});
  try {
    return await Promise.race([
      played,
      delay(BUDGET_MS, undefined, { signal: over.signal }).then(() => {
        throw new Error(`it did not end within ${BUDGET_MS} ms`);
      }),
    ]);
  } catch (error) {
    const problems = [error instanceof Error ? error.message : String(error)];
    return { kill, problems, unknown: 0, effects: 0, callMs: [] };
  } finally {
    over.abort();
    run.remove();
  }
}

class Run {
  readonly #dist: string;
  readonly #kill: Kill;
  readonly #dir = mkdtempSync(join(tmpdir(), 'mcpose-hold-crash-'));
  readonly #effectsFile = join(this.#dir, 'effects.jsonl');
  readonly #controlFile = join(this.#dir, 'control.json');
  readonly #clockFile = join(this.#dir, 'clock');
  readonly #pidFile = join(this.#dir, 'upstream.pid');
  readonly #children: ChildProcessWithoutNullStreams[] = [];
  readonly #callMs: number[] = [];
  #offset = 0;

  constructor(dist: string, kill: Kill) {
    this.#dist = dist;
    this.#kill = kill;
  }

  async play(): Promise<RunResult> {
    await this.#setUp();
    const kill = this.#kill;
    const point =
      typeof kill === 'object' && 'at' in kill ? kill.at : undefined;
    if (point === 'upstream-before-answer') {
      // Long enough to be killed first, on any machine.
      writeFaults(this.#controlFile, { volume_delete: 'slow 60000' });
    }

    const first = await this.#start(
      [...NODE, ENTRY, this.#dir, ...UPSTREAM],
      point,
    );
    await this.#callUntilDead(first, point);
    if (kill === 'never' || point?.startsWith('upstream-')) {
      first.child.stdin.end();
    } else if (point === 'during-approval') {
      // The approver died, and the client starts its server again.
      first.child.kill('SIGKILL');
    }
    const ending = await first.exited;
    const shouldDie = kill !== 'never' && !point?.startsWith('upstream-');
    if (shouldDie && ending !== 'SIGKILL') {
      throw new Error(
        `the wrapper was not killed, it ended with ${ending}: ${first.stderr()}`,
      );
    }
    await this.#upstreamGone();
    const crashed = this.#snapshot(await this.#records());

    writeFaults(this.#controlFile, {});
    this.#offset = AFTER_DEADLINE_MS;
    writeFileSync(this.#clockFile, String(this.#offset));
    const second = await this.#start([
      ...[process.execPath, join(this.#dist, 'cli.js'), 'wrap'],
      ...['--state', this.#dir, '--', ...UPSTREAM],
    ]);
    const retry = await this.#call(second);
    const retried = this.#snapshot(await this.#records());
    if (retry === 'held') {
      await this.#approve();
      const reply = await this.#call(second);
      if (reply !== 'ok') {
        throw new Error(`the approved retry was ${reply}: ${second.stderr()}`);
      }
    }
    second.child.stdin.end();
    await second.exited;
    await this.#upstreamGone();
    const ended = this.#snapshot(await this.#records());

    const observed: Observed = {
      crashed,
      retry,
      retried,
      ended,
      verifyFailure: await this.#verify(),
    };
    return {
      kill,
      problems: [...this.#landing(crashed, point), ...problemsOf(observed)],
      unknown: ended.records.filter((body) => body['outcome'] === 'unknown')
        .length,
      effects: crashed.effects.length,
      callMs: this.#callMs,
    };
  }

  /** Whether the crash left what it must leave at this point. */
  #landing(crashed: Snapshot, point: Point | undefined): string[] {
    if (point === undefined) return [];
    const { reached, effects } = EXPECTED[point];
    const actual = reachedIn(crashed);
    const counted = crashed.effects.length;
    return [
      ...(actual === reached
        ? []
        : [`the crash must leave the call ${reached}, and it is ${actual}`]),
      ...(effects === undefined || counted === effects
        ? []
        : [
            `the crash must leave ${effects} effects, and there are ${counted}`,
          ]),
    ];
  }

  /** The client calls, a person approves, and the client calls again. */
  async #callUntilDead(
    wrapper: Wrapper,
    point: Point | undefined,
  ): Promise<void> {
    const kill = this.#kill;
    for (const number of [1, 2] as const) {
      let killed: Promise<unknown> | undefined;
      if (typeof kill === 'object' && 'duringCall' in kill) {
        if (kill.duringCall === number) {
          killed = delay(kill.afterMs).then(() =>
            wrapper.child.kill('SIGKILL'),
          );
        }
      }
      const started = performance.now();
      const reply = await this.#call(wrapper);
      this.#callMs.push(performance.now() - started);
      await killed;
      if (killed || reply === 'gone' || number === 2) return;
      if (reply !== 'held') {
        throw new Error(`the first call was ${reply}: ${wrapper.stderr()}`);
      }
      if (point === 'during-approval') {
        const args = [ENTRY, '--approve', this.#dir, await this.#pendingHold()];
        const approver = this.#spawn([...NODE, ...args], point);
        const ending = await approver.exited;
        if (ending !== 'SIGKILL') {
          throw new Error(`the approver was not killed: ${approver.stderr()}`);
        }
        return;
      }
      await this.#approve();
    }
  }

  // ── Processes ──────────────────────────────────────────────────────────────

  #spawn(command: readonly string[], point?: Point): Started {
    const child = spawn(command[0]!, command.slice(1), {
      env: {
        ...process.env,
        EFFECTS_FILE: this.#effectsFile,
        CONTROL_FILE: this.#controlFile,
        EVIDENCE_CLOCK_FILE: this.#clockFile,
        UPSTREAM_PID_FILE: this.#pidFile,
        NODE_OPTIONS: `${process.env['NODE_OPTIONS'] ?? ''} --import ${CLOCK}`,
        CRASH_DIST: this.#dist,
        ...(point && { CRASH_POINT: point }),
      },
      stdio: 'pipe',
    });
    this.#children.push(child);
    // What is written to a process that has died is lost, as it should be.
    child.stdin.on('error', () => {});
    let stderr = '';
    child.stderr.on('data', (text) => (stderr += String(text)));
    const exited = new Promise<number | NodeJS.Signals | null>((resolve) =>
      child.once('close', (code, signal) => resolve(signal ?? code)),
    );
    return { child, exited, stderr: () => stderr };
  }

  async #start(command: readonly string[], point?: Point): Promise<Wrapper> {
    rmSync(this.#pidFile, { force: true });
    const started = this.#spawn(command, point);
    const { child, exited, stderr } = started;
    const client = new Client({ name: 'crash-client', version: '0.0.0' });
    // The two ends of a stdio connection read and write alike.
    const transport = new StdioServerTransport(child.stdout, child.stdin);
    await Promise.race([
      client.connect(transport),
      exited.then(() => {
        throw new Error(`the wrapper did not start: ${stderr()}`);
      }),
    ]);
    return { ...started, client };
  }

  async #call({ client, exited }: Wrapper): Promise<Reply> {
    const called = client.callTool(CALL, { timeout: BUDGET_MS }).then(
      (result): Reply => {
        if (result._meta?.['mcpose/hold'] !== undefined) return 'held';
        return result.isError === true ? 'other' : 'ok';
      },
      (): Reply => 'gone',
    );
    return Promise.race([called, exited.then((): Reply => 'gone')]);
  }

  /** What the upstream still does counts, so it has to be over. */
  async #upstreamGone(): Promise<void> {
    const pid = Number(readFileSync(this.#pidFile, 'utf8'));
    for (let waited = 0; waited < 20_000; waited += 10) {
      if (!isRunning(pid)) return;
      await delay(10);
    }
    throw new Error('the upstream did not end with its client');
  }

  // ── State ──────────────────────────────────────────────────────────────────

  readonly #now = () => Date.now() + this.#offset;

  async #setUp(): Promise<void> {
    writeFileSync(this.#clockFile, '0');
    writeFileSync(join(this.#dir, 'policy.json'), JSON.stringify(POLICY));
    const { createKeys } = await this.#load<Sources['keys']>('keys.js');
    const { createLedger } =
      await this.#load<Sources['store']>('ledger/store.js');
    const { activatePolicy } =
      await this.#load<Sources['activate']>('policy/activate.js');
    createKeys(this.#dir);
    const ledger = createLedger({
      stateDir: this.#dir,
      keys: await this.#keys(),
    });
    activatePolicy(await this.#policy(), ledger, 'os:harness');
    ledger.close();
  }

  #load<T>(path: string): Promise<T> {
    const { href } = pathToFileURL(join(this.#dist, path));
    return import(/* @vite-ignore */ href) as Promise<T>;
  }

  async #keys() {
    const { loadKeys } = await this.#load<Sources['keys']>('keys.js');
    return loadKeys({ stateDir: this.#dir, env: {} });
  }

  async #policy() {
    const { loadPolicy } = await this.#load<Sources['load']>('policy/load.js');
    return loadPolicy(this.#dir);
  }

  async #withLedger<T>(
    use: (ledger: ReturnType<Sources['store']['openLedger']>) => T,
  ): Promise<Awaited<T>> {
    const { openLedger } =
      await this.#load<Sources['store']>('ledger/store.js');
    const ledger = openLedger({
      stateDir: this.#dir,
      keys: await this.#keys(),
      now: this.#now,
    });
    try {
      return await use(ledger);
    } finally {
      ledger.close();
    }
  }

  #records() {
    return this.#withLedger((ledger) =>
      [...ledger.read()].map(({ body }) => body),
    );
  }

  #snapshot(records: Snapshot['records']): Snapshot {
    return { records, effects: readEffects(this.#effectsFile).lines };
  }

  #pendingHold(): Promise<string> {
    return this.#withLedger((ledger) => {
      const [hold, ...others] = ledger.all(
        "SELECT hold_id FROM holds WHERE state = 'pending'",
      );
      if (!hold || others.length > 0) throw new Error('not one pending hold');
      return hold['hold_id'] as string;
    });
  }

  async #approve(): Promise<void> {
    const holdId = await this.#pendingHold();
    const policy = await this.#policy();
    await this.#withLedger((ledger) =>
      approveAsDana(this.#dist, ledger, policy, holdId, this.#now),
    );
  }

  async #verify(): Promise<string | undefined> {
    const { verifyTrail } = await this.#load<Sources['verify']>('verify.js');
    const { publicKey } = await this.#keys();
    const records = await this.#withLedger((ledger) => [...ledger.read()]);
    const result = await verifyTrail(records, {
      publicKey,
      checkpoints: readFileSync(join(this.#dir, 'checkpoints.jsonl'), 'utf8')
        .split('\n')
        .filter((line) => line !== ''),
    });
    return result.ok ? undefined : result.failure.message;
  }

  remove(): void {
    for (const child of this.#children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    if (existsSync(this.#pidFile)) {
      const pid = Number(readFileSync(this.#pidFile, 'utf8'));
      if (isRunning(pid)) process.kill(pid, 'SIGKILL');
    }
    rmSync(this.#dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

interface Started {
  readonly child: ChildProcessWithoutNullStreams;
  /** The exit code, or the signal that ended it. */
  readonly exited: Promise<number | NodeJS.Signals | null>;
  readonly stderr: () => string;
}

interface Wrapper extends Started {
  readonly client: Client;
}

interface Sources {
  keys: typeof import('../../src/keys.js');
  store: typeof import('../../src/ledger/store.js');
  load: typeof import('../../src/policy/load.js');
  activate: typeof import('../../src/policy/activate.js');
  verify: typeof import('../../src/verify.js');
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ── The sweep ────────────────────────────────────────────────────────────────

export interface SweepSize {
  /** Runs for each named point. */
  readonly perPoint: number;
  /** Runs that are killed after a random delay. */
  readonly random: number;
}

/** What criterion P5 is judged on. */
export const FULL_SWEEP: SweepSize = { perPoint: 50, random: 500 };

/** Where the full sweep runs by itself. */
const JOB = '.github/workflows/hold-crash.yml';

/** Runs every fault point, and then the random delays. */
export async function sweep(
  dist: string,
  { perPoint, random }: SweepSize,
  parallel = Math.max(1, Math.floor(availableParallelism() / 2)),
): Promise<RunResult[]> {
  const inParallel = async (kills: readonly Kill[]): Promise<RunResult[]> => {
    const results: RunResult[] = [];
    const left = kills.entries();
    const worker = async () => {
      for (const [i, kill] of left) results[i] = await crashRun(dist, kill);
    };
    await Promise.all(Array.from({ length: parallel }, worker));
    return results;
  };
  const repeated = (kill: Kill) => Array.from({ length: perPoint }, () => kill);

  // The same call with no kill, which also says how long the calls take here.
  const whole = await inParallel(repeated('never'));
  const named = await inParallel(
    [...POINTS, ...UPSTREAM_POINTS].flatMap((at) => repeated({ at })),
  );
  const longest = [0, 1].map((i) =>
    median(whole.flatMap(({ callMs }) => callMs[i] ?? [])),
  );
  const delays = Array.from({ length: random }, (_, i): Kill => {
    // The second call has most of the steps.
    const duringCall = i % 4 === 0 ? 1 : 2;
    const afterMs = Math.random() * 1.3 * longest[duringCall - 1]!;
    return { duringCall, afterMs };
  });
  return [...whole, ...named, ...(await inParallel(delays))];
}

const median = (values: number[]): number =>
  values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 100;

const nameOf = (kill: Kill): string =>
  kill === 'never' ? 'no-kill' : 'at' in kill ? kill.at : 'random-delay';

/** Criterion P5, which a smaller sweep leaves incomplete. */
export function judgeCrashes(results: readonly RunResult[]): Judged {
  const counts: Record<
    string,
    { runs: number; unknown: number; effectsAtCrash: number }
  > = {};
  const failures: string[] = [];
  for (const { kill, problems, unknown, effects } of results) {
    const name = nameOf(kill);
    const entry = (counts[name] ??= { runs: 0, unknown: 0, effectsAtCrash: 0 });
    entry.runs++;
    entry.unknown += unknown;
    entry.effectsAtCrash += effects;
    const where =
      typeof kill === 'object' && 'duringCall' in kill
        ? `${name} (call ${kill.duringCall}, ${kill.afterMs.toFixed(1)} ms)`
        : name;
    failures.push(...problems.map((problem) => `${where}: ${problem}`));
  }
  const enough =
    [...POINTS, ...UPSTREAM_POINTS].every(
      (point) => (counts[point]?.runs ?? 0) >= FULL_SWEEP.perPoint,
    ) && (counts['random-delay']?.runs ?? 0) >= FULL_SWEEP.random;
  return {
    status: failures.length > 0 ? 'unmet' : enough ? 'met' : 'incomplete',
    judgedOn: results.length,
    failures,
    counts,
    job: JOB,
  };
}
