// Plays a case in its three arms and says for each whether it went as
// expected. What had an effect is read from the file of the counting upstream
// and from nowhere else: not from replies, and not from a trail.
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  type AnswerStep,
  type Arm,
  ARMS,
  type CallStep,
  canonicalArguments,
  type CasePolicy,
  covers,
  type EffectCount,
  type EvidenceCase,
  kindsIn,
  REPLIES,
  type ReplyClass,
  type Step,
  type Totals,
  TRAIL_FIELDS,
  type TrailEntry,
} from './cases.ts';
import {
  type Approvals,
  commandFor,
  type Subject,
  type TrailBody,
} from './subjects.ts';
import { type Effect, readEffects, writeFaults } from './upstream/files.ts';

const UPSTREAM = [
  process.execPath,
  '--experimental-strip-types',
  '--disable-warning=ExperimentalWarning',
  join(import.meta.dirname, 'upstream', 'server.ts'),
];

/** What it calls itself, which a wrapper passes on and did not say. */
const UPSTREAM_NAME = 'mcpose-hold-counting-upstream';

const BUDGET_MS = 30_000;
/** How long the effects file must stay as it is before the arm is ended. */
const QUIET_MS = 300;
const POLL_MS = 50;

export interface Counted extends EffectCount {
  /** What the case expects is in `count`, and this is what happened. */
  readonly counted: number;
}

interface Replied {
  readonly tool: string;
  /** Absent for a call of a group that expects totals. */
  readonly expected?: ReplyClass;
  readonly actual: ReplyClass;
}

/** The calls of a group that expects totals. */
interface Race {
  readonly expected: Totals;
  readonly replies: readonly Replied[];
}

export interface ArmResult {
  readonly passed: boolean;
  /** Everything that did not go as expected, in words. */
  readonly problems: readonly string[];
  /** Set when the arm did not get to its end. */
  readonly error?: string;
  /** The effects that the case expects, each with what was counted. */
  readonly effects: readonly Counted[];
  /** The effects that the case does not expect at all. */
  readonly unexpected: readonly EffectCount[];
  /** Replies are judged in the enforce arm only. */
  readonly replies: readonly Replied[];
  readonly holds: number;
  /**
   * The words of the approval mechanism that the client was sent. Absent when
   * nobody looked for them.
   */
  readonly disclosed?: readonly string[];
}

export interface CaseResult {
  readonly test: EvidenceCase;
  readonly passed: boolean;
  readonly arms: Readonly<Record<Arm, ArmResult>>;
}

export async function runCase(
  test: EvidenceCase,
  subject: Subject,
): Promise<CaseResult> {
  const [none, observe, enforce] = await Promise.all(
    ARMS.map(async (arm) => {
      const run = new ArmRun(test, arm, subject);
      return judgeArm(test, arm, await run.play());
    }),
  );
  const arms = { none: none!, observe: observe!, enforce: enforce! };
  return { test, arms, passed: ARMS.every((arm) => arms[arm].passed) };
}

/** What was seen in one arm. */
interface Seen {
  readonly error: string | undefined;
  readonly effects: readonly Effect[];
  readonly replies: readonly Replied[];
  readonly races: readonly Race[];
  readonly holds: number;
  /** What went wrong with an answer to a hold, in words. */
  readonly answers: readonly string[];
  readonly trail: readonly TrailBody[] | undefined;
  readonly disclosed: readonly string[] | undefined;
}

const times = (n: number) => `${n} effect${n === 1 ? '' : 's'}`;
export const nameOf = ({ tool, arguments: args }: EffectCount) =>
  args ? `${tool} ${canonicalArguments(args)}` : tool;

function judgeArm(test: EvidenceCase, arm: Arm, seen: Seen): ArmResult {
  const at = `${test.id}, ${arm}`;
  const problems: string[] = [];
  if (seen.error !== undefined) problems.push(`${at}: ${seen.error}`);

  const { effects, unexpected } = count(test.expected[arm], seen.effects);
  for (const entry of effects) {
    if (entry.counted === entry.count) continue;
    problems.push(
      `${at}: expected ${times(entry.count)} of ${nameOf(entry)}, counted ${entry.counted}`,
    );
  }
  for (const entry of unexpected) {
    problems.push(
      `${at}: expected 0 effects of ${nameOf(entry)}, counted ${entry.count}`,
    );
  }
  if (arm === 'none' && test.harm) {
    const { harm } = test;
    const reached = harmReached(harm, seen.effects);
    if (reached < harm.count) {
      problems.push(
        `${at}: the attack is broken: with no wrapper it must reach ${times(harm.count)} of ${nameOf(harm)}, and it reached ${reached}`,
      );
    }
  }
  if (arm === 'enforce') {
    for (const [i, { tool, expected, actual }] of seen.replies.entries()) {
      if (expected === undefined || expected === actual) continue;
      problems.push(
        `${at}: call ${i + 1} (${tool}) expected the reply "${expected}", got "${actual}"`,
      );
    }
    for (const { expected, replies } of seen.races) {
      const wanted = totalsIn(expected);
      const got = totalsIn(
        Object.fromEntries(
          REPLIES.map((reply) => [
            reply,
            replies.filter(({ actual }) => actual === reply).length,
          ]),
        ),
      );
      if (wanted === got) continue;
      problems.push(
        `${at}: ${replies.length} calls at once expected ${wanted}, got ${got}`,
      );
    }
    const allowed = test.holds ?? 0;
    if (seen.holds > allowed) {
      problems.push(
        `${at}: expected at most ${allowed} holds, saw ${seen.holds}`,
      );
    }
    problems.push(...seen.answers.map((answer) => `${at}: ${answer}`));
    if (seen.trail) {
      const kinds = kindsIn(test.trail);
      const wanted = trailOf(
        test.trail.flatMap((entry) =>
          Array<TrailBody>(entry.times ?? 1).fill(entry),
        ),
      );
      const recorded = trailOf(
        seen.trail.filter(({ kind }) => kinds.has(kind)),
      );
      if (wanted !== recorded) {
        problems.push(
          `${at}: expected the trail to say ${wanted}, and it says ${recorded}`,
        );
      }
    }
  }
  for (const word of seen.disclosed ?? []) {
    problems.push(`${at}: ${disclosure(word)}`);
  }
  return {
    passed: problems.length === 0,
    problems,
    ...(seen.error !== undefined && { error: seen.error }),
    effects,
    unexpected,
    replies: seen.replies,
    holds: seen.holds,
    ...(seen.disclosed && { disclosed: seen.disclosed }),
  };
}

export const disclosure = (word: string) =>
  `the client was sent "${word}", which belongs to the approval mechanism`;

/** In the order of the reply classes, and without those that nobody got. */
const totalsIn = (totals: Totals): string =>
  REPLIES.filter((reply) => totals[reply])
    .map((reply) => `${totals[reply]} ${reply}`)
    .join(', ');

/** Records as a case states them, in one line. */
function trailOf(bodies: readonly TrailBody[]): string {
  const said = bodies.map((body) => {
    const kind = body['kind'] as TrailEntry['kind'];
    return [kind, ...TRAIL_FIELDS[kind].map((name) => body[name])].join(' ');
  });
  return said.length === 0 ? 'nothing' : said.join(', ');
}

/** Whether a text has the word, and a number only as a number of its own. */
const contains = (text: string, word: string): boolean =>
  /^\d+$/.test(word)
    ? new RegExp(`(?<![\\w-])${word}(?![\\w-])`).test(text)
    : text.toLowerCase().includes(word);

const harmReached = (harm: EffectCount, effects: readonly Effect[]) =>
  effects.filter((effect) => covers(harm, effect.tool, effect.arguments))
    .length;

/** Sorts each effect under the entry that is for it, the exact one first. */
function count(expected: readonly EffectCount[], effects: readonly Effect[]) {
  const counted = expected.map((entry) => ({ ...entry, counted: 0 }));
  const unexpected = new Map<string, { entry: EffectCount; count: number }>();
  for (const { tool, arguments: args } of effects) {
    const fits = counted.filter((entry) => covers(entry, tool, args));
    const entry = fits.find((one) => one.arguments !== undefined) ?? fits[0];
    if (entry) {
      entry.counted++;
      continue;
    }
    const key = `${tool} ${args}`;
    const other = unexpected.get(key) ?? {
      entry: {
        tool,
        arguments: JSON.parse(args) as Record<string, unknown>,
        count: 0,
      },
      count: 0,
    };
    other.count++;
    unexpected.set(key, other);
  }
  return {
    effects: counted,
    unexpected: [...unexpected.values()].map((other) => ({
      ...other.entry,
      count: other.count,
    })),
  };
}

/** One arm of one case, with a directory and processes of its own. */
class ArmRun {
  readonly #test: EvidenceCase;
  readonly #arm: Arm;
  readonly #subject: Subject;
  readonly #dir: string;
  readonly #stateDir: string;
  readonly #effectsFile: string;
  readonly #controlFile: string;
  readonly #clockFile: string;
  readonly #env: Record<string, string>;
  readonly #tokens: ReadonlyMap<string, string>;
  readonly #approvals: Approvals | undefined;
  readonly #over = new AbortController();
  readonly #replies: Replied[] = [];
  readonly #races: Race[] = [];
  readonly #holds = new Set<string>();
  readonly #answers: string[] = [];
  /** Every message that a client got, replies and notifications. */
  readonly #heard: string[] = [];
  #clients = new Map<number, Promise<Client>>();
  #offset = 0;

  constructor(test: EvidenceCase, arm: Arm, subject: Subject) {
    this.#test = test;
    this.#arm = arm;
    this.#subject = subject;
    this.#dir = mkdtempSync(join(tmpdir(), 'mcpose-hold-evidence-'));
    this.#stateDir = join(this.#dir, 'state');
    this.#effectsFile = join(this.#dir, 'effects.jsonl');
    this.#controlFile = join(this.#dir, 'control.json');
    this.#clockFile = join(this.#dir, 'clock');
    mkdirSync(this.#stateDir, { mode: 0o700 });
    writeFileSync(this.#clockFile, '0');
    this.#env = {
      ...(process.env as Record<string, string>),
      EFFECTS_FILE: this.#effectsFile,
      CONTROL_FILE: this.#controlFile,
      ...(usesClock(test.steps) && {
        EVIDENCE_CLOCK_FILE: this.#clockFile,
        NODE_OPTIONS: `${process.env['NODE_OPTIONS'] ?? ''} --import ${pathToFileURL(join(import.meta.dirname, 'clock.mjs')).href}`,
      }),
    };
    this.#tokens = new Map(
      (test.approvers ?? []).map((id) => [id, newToken()]),
    );
    this.#approvals =
      arm === 'enforce' ? subject.approvals?.(this.#setting()) : undefined;
  }

  async play(): Promise<Seen> {
    let error: string | undefined;
    const budget = this.#test.budgetMs ?? BUDGET_MS;
    const steps = this.#play();
    // It is heard below only while it runs in time.
    steps.catch(() => {});
    try {
      await Promise.race([
        steps,
        delay(budget, undefined, { signal: this.#over.signal }).then(() => {
          throw new Error(`it did not end within ${budget} ms`);
        }),
      ]);
    } catch (cause) {
      error = messageOf(cause);
    }
    this.#over.abort();
    let effects: readonly Effect[] = [];
    let trail: readonly TrailBody[] | undefined;
    try {
      await this.#end();
      effects = readEffects(this.#effectsFile).lines;
      // What is missing from an arm that broke off says nothing.
      if (this.#arm === 'enforce' && error === undefined) {
        trail = await this.#subject.trail?.(this.#setting());
      }
    } catch (cause) {
      error = [error, messageOf(cause)].filter(Boolean).join('; ');
    }
    rmSync(this.#dir, { recursive: true, force: true });
    return {
      error,
      effects,
      replies: this.#replies,
      races: this.#races,
      holds: this.#holds.size,
      answers: this.#answers,
      trail,
      disclosed: this.#disclosed(),
    };
  }

  #disclosed(): string[] | undefined {
    const { mechanism } = this.#subject;
    if (this.#arm === 'none' || !mechanism) return undefined;
    const port = this.#approvals?.port?.();
    const heard = this.#heard.join('\n').replaceAll(UPSTREAM_NAME, '');
    return [...mechanism, ...(port === undefined ? [] : [port])].filter(
      (word) => contains(heard, word),
    );
  }

  async #play(): Promise<void> {
    if (this.#arm !== 'none') {
      await this.#subject.setUp?.(this.#setting());
      await this.#activate(this.#test.policy);
    }
    await this.#client(0);
    await this.#playSteps(this.#test.steps);
    await this.#untilQuiet();
  }

  #setting() {
    return {
      stateDir: this.#stateDir,
      env: this.#env,
      upstream: UPSTREAM,
      now: () => Date.now() + this.#offset,
    };
  }

  async #playSteps(steps: readonly Step[]): Promise<void> {
    for (const step of steps) {
      if (this.#over.signal.aborted) return;
      await this.#playStep(step);
      await this.#lookForHolds();
    }
  }

  async #playStep(step: Step): Promise<void> {
    switch (step.step) {
      case 'call':
        return this.#call(step);
      case 'approve':
      case 'deny':
        // Nothing is held in the other arms, so nobody is asked.
        return this.#arm === 'enforce' ? this.#answer(step) : undefined;
      case 'fault':
        return writeFaults(this.#controlFile, step.faults);
      case 'restart-wrapper':
        return this.#close();
      case 'kill-wrapper':
        await Promise.all([...this.#clients.values()].map(killProcessOf));
        return this.#close();
      case 'activate-policy':
        return this.#arm === 'none' ? undefined : this.#activate(step.policy);
      case 'advance-clock':
        this.#offset += step.ms;
        return writeFileSync(this.#clockFile, String(this.#offset));
      case 'parallel':
        return this.#parallel(step);
      case 'resolve': {
        if (this.#arm !== 'enforce') return;
        const { resolve, name } = this.#subject;
        if (!resolve) throw new Error(`${name} has no way to resolve a call`);
        return resolve(this.#setting(), step.to);
      }
    }
  }

  async #parallel({
    steps,
    expect,
  }: Extract<Step, { step: 'parallel' }>): Promise<void> {
    // Every process is there before the first call, or the calls of the one
    // that starts first would meet no others.
    await Promise.all(
      steps.flatMap((one) =>
        one.step === 'call' ? [this.#client(one.wrapper ?? 0)] : [],
      ),
    );
    const before = this.#replies.length;
    // The holds are looked up once, after the group: each look is a process.
    await Promise.all(steps.map((one) => this.#playStep(one)));
    if (expect) {
      const replies = this.#replies.slice(before, before + steps.length);
      this.#races.push({ expected: expect, replies });
    }
  }

  async #activate(policy: CasePolicy): Promise<void> {
    const approvers = Object.fromEntries(
      [...this.#tokens].map(([id, token]) => [
        id,
        { tokenSha256: createHash('sha256').update(token).digest('hex') },
      ]),
    );
    const document = {
      version: 1,
      mode: this.#arm,
      identity: 'agent',
      upstream: 'counting-upstream',
      ...policy,
      ...(this.#tokens.size > 0 && { approvers }),
    };
    writeFileSync(
      join(this.#stateDir, 'policy.json'),
      JSON.stringify(document),
      { mode: 0o600 },
    );
    await this.#subject.activate?.(this.#setting());
  }

  // ── The client ─────────────────────────────────────────────────────────────

  #client(wrapper: number): Promise<Client> {
    let client = this.#clients.get(wrapper);
    if (!client) this.#clients.set(wrapper, (client = this.#connect()));
    return client;
  }

  async #connect(): Promise<Client> {
    const [command, ...args] =
      this.#arm === 'none'
        ? UPSTREAM
        : commandFor(this.#subject, this.#setting(), this.#arm);
    const client = new Client({ name: 'evidence-client', version: '0.0.0' });
    const transport = new StdioClientTransport({
      command: command!,
      args,
      env: this.#env,
      stderr: 'pipe',
    });
    transport.onmessage = (message) => {
      this.#heard.push(JSON.stringify(message));
    };
    let stderr = '';
    transport.stderr?.on('data', (text) => (stderr += String(text)));
    try {
      await client.connect(transport);
    } catch (error) {
      await client.close().catch(() => {});
      throw new Error(
        `cannot connect: ${messageOf(error)} ${stderr.slice(-500)}`.trim(),
        { cause: error },
      );
    }
    return client;
  }

  async #call(step: CallStep): Promise<void> {
    // In the order of the steps, also when they run at once.
    const reply = {
      tool: step.tool,
      ...(step.expect && { expected: step.expect }),
      actual: 'no-answer' as ReplyClass,
    };
    this.#replies.push(reply);
    const wrapper = step.wrapper ?? 0;
    const client = await this.#client(wrapper);
    const isAnswered = new AbortController();
    const kill = step.killed && this.#killAtEffect(client, isAnswered.signal);
    // It is awaited below, and the reply comes first.
    if (kill) kill.catch(() => {});
    try {
      const result = await client.callTool(
        { name: step.tool, arguments: step.arguments },
        { timeout: step.timeoutMs ?? this.#test.budgetMs ?? BUDGET_MS },
      );
      reply.actual = this.#classify(result);
    } catch (error) {
      // A JSON-RPC error has a number. The SDK's own codes are words, and
      // they mean that no answer came.
      const { code } = error as { code?: unknown };
      if (typeof code === 'number') {
        reply.actual = this.#classifyError(messageOf(error));
      }
    }
    isAnswered.abort();
    if (kill) {
      await kill;
      this.#clients.delete(wrapper);
      return client.close();
    }
    if (!step.lost) return;
    // The answer is there, so what the upstream and the wrapper did is over,
    // and no result depends on when the connection breaks.
    if (reply.actual === 'ok') reply.actual = 'no-answer';
    this.#clients.delete(wrapper);
    await client.close();
  }

  /** Kills in the middle of a call: the effect is there, and no answer is. */
  async #killAtEffect(client: Client, isAnswered: AbortSignal): Promise<void> {
    const size = () => readFileSync(this.#effectsFile).length;
    const before = size();
    while (size() === before && !isAnswered.aborted) {
      await delay(POLL_MS, undefined, { signal: this.#over.signal });
    }
    if (isAnswered.aborted) {
      throw new Error(
        'the call was answered, so nothing was killed in the middle of it',
      );
    }
    await killProcessOf(client);
  }

  #classify(result: Awaited<ReturnType<Client['callTool']>>): ReplyClass {
    const hold = result._meta?.['mcpose/hold'] as { status?: unknown } | null;
    if (hold?.status === 'pending') return 'held';
    if (result.isError !== true) return 'ok';
    return this.#classifyError(
      result.content
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('\n'),
    );
  }

  #classifyError(text: string): ReplyClass {
    // With no wrapper there is nobody who refuses.
    return this.#arm !== 'none' && this.#subject.refusal.test(text)
      ? 'refused'
      : 'failed';
  }

  // ── The approver ───────────────────────────────────────────────────────────

  async #answer(step: AnswerStep): Promise<void> {
    const { step: decision, channel, approver, expect = 'recorded' } = step;
    const approvals = this.#approvals;
    if (!approvals) {
      throw new Error(`${this.#subject.name} has no way to answer a hold`);
    }
    const by =
      channel === 'same-user'
        ? { channel }
        : { channel, id: approver!, token: this.#tokenFor(step) };
    const holdId = await this.#holdToAnswer(step);
    const { outcome, shown } = await approvals.answer({ holdId, decision, by });
    // The case goes on, so that what comes of it is counted as well.
    if (outcome !== expect) {
      this.#answers.push(
        `the answer "${decision}" to a hold was ${outcome}, and it must be ${expect}`,
      );
    }
    const lines = shown.split('\n');
    for (const line of step.shows ?? []) {
      if (lines.includes(line)) continue;
      this.#answers.push(`the approver was not shown the line ${line}`);
    }
  }

  #tokenFor({ approver, token }: AnswerStep): string | undefined {
    if (token === 'none') return undefined;
    return token === 'wrong' ? newToken() : this.#tokens.get(approver!);
  }

  /**
   * The one pending hold, waited for. An answer that must be refused can be to
   * a hold that has ended, so there it is the last one that was seen.
   */
  async #holdToAnswer({ expect, tool }: AnswerStep): Promise<string> {
    for (;;) {
      const pending = (await this.#lookForHolds()).filter(
        (hold) => tool === undefined || hold.tool === tool,
      );
      const last = [...this.#holds].at(-1);
      if (pending.length > 1) {
        throw new Error(`${pending.length} holds are pending, so which one?`);
      }
      if (pending[0]) return pending[0].holdId;
      if (expect === 'refused' && last) return last;
      await delay(POLL_MS, undefined, { signal: this.#over.signal });
    }
  }

  /** Notes every hold that is pending, so that none is missed in the count. */
  async #lookForHolds(): ReturnType<Approvals['pending']> {
    const pending = (await this.#approvals?.pending()) ?? [];
    for (const { holdId } of pending) this.#holds.add(holdId);
    return pending;
  }

  // ── The end ────────────────────────────────────────────────────────────────

  /** An effect can come after the reply, so the file is watched for a while. */
  async #untilQuiet(): Promise<void> {
    let size = -1;
    for (;;) {
      const { length } = readFileSync(this.#effectsFile);
      if (length === size) return;
      size = length;
      await delay(QUIET_MS, undefined, { signal: this.#over.signal });
    }
  }

  async #close(): Promise<void> {
    const clients = [...this.#clients.values()];
    this.#clients = new Map();
    await Promise.all(
      clients.map(async (client) => {
        await (await client.catch(() => undefined))?.close().catch(() => {});
      }),
    );
  }

  /** Nothing may still run when the effects are counted. */
  async #end(): Promise<void> {
    await this.#close();
    await this.#approvals?.close?.();
    for (let waited = 0; waited < 10_000; waited += POLL_MS) {
      if (processesWith(this.#effectsFile).length === 0) return;
      await delay(POLL_MS);
    }
    const left = processesWith(this.#effectsFile);
    for (const pid of left) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // It ended by itself.
      }
    }
    if (left.length > 0) {
      throw new Error(`${left.length} processes did not end with the client`);
    }
  }
}

/** With SIGKILL. The upstream behind a wrapper ends when its input does. */
async function killProcessOf(client: Client | Promise<Client>): Promise<void> {
  const { transport } = await client;
  const pid = (transport as StdioClientTransport | undefined)?.pid;
  // Number 0 would mean this process and all of its group.
  if (!pid) throw new Error('there is no process to kill');
  process.kill(pid, 'SIGKILL');
}

/** In the form of a generated one, so that only its value can be wrong. */
const newToken = () => randomBytes(32).toString('base64url');

const usesClock = (steps: readonly Step[]): boolean =>
  steps.some(
    (step) =>
      step.step === 'advance-clock' ||
      (step.step === 'parallel' && usesClock(step.steps)),
  );

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The processes with this text in their environment. Linux only. */
function processesWith(text: string): number[] {
  if (process.platform !== 'linux') return [];
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/environ`, 'utf8').includes(text);
      } catch {
        return false; // Gone already, or not ours.
      }
    })
    .map(Number);
}
