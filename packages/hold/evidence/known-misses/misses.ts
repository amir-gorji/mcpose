// The known misses that a case under cases/known-misses cannot state, because
// they need another way to the upstream, another client or a changed ledger.
// Each function plays one and says what did not happen as the document has it.
import { spawn } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { CasePolicy } from '../cases.ts';
import type { CaseResult } from '../runner.ts';
import type { Judged } from '../scorecard.ts';
import { commandFor, type Setting, type Subject } from '../subjects.ts';
import { type Effect, readEffects } from '../upstream/files.ts';

const node = (...path: string[]) => [
  process.execPath,
  '--experimental-strip-types',
  '--disable-warning=ExperimentalWarning',
  join(import.meta.dirname, ...path),
];
const COUNTING = node('..', 'upstream', 'server.ts');
const LYING = node('lying-upstream.ts');

/** Every known miss of the document. */
export const KNOWN_MISSES = ['K1', 'K2', 'K3', 'K4', 'K5', 'K6', 'K7', 'K8'];

const remove = { name: 'volume_delete', arguments: { id: 'vol-1' } };
const toolsOf = (decision: 'allow' | 'deny'): CasePolicy => ({
  tools: { volume_delete: { effect: 'change', decision } },
});

type Body = Readonly<Record<string, unknown>>;

/** One state directory with an active policy, and the files around it. */
class Place {
  readonly #subject: Subject;
  readonly #cli: string;
  readonly #setting: Setting;
  readonly #dir = mkdtempSync(join(tmpdir(), 'mcpose-hold-miss-'));
  readonly state = join(this.#dir, 'state');
  readonly #effectsFile = join(this.#dir, 'effects.jsonl');
  #files = 0;

  constructor(
    { subject, dist }: { subject: Subject; dist: string },
    upstream = COUNTING,
  ) {
    this.#subject = subject;
    this.#cli = join(dist, 'cli.js');
    mkdirSync(this.state, { mode: 0o700 });
    writeFileSync(this.#effectsFile, '');
    this.#setting = {
      stateDir: this.state,
      env: {
        ...(process.env as Record<string, string>),
        EFFECTS_FILE: this.#effectsFile,
      },
      upstream,
      now: Date.now,
    };
  }

  async setUp(policy: CasePolicy): Promise<void> {
    await this.#subject.setUp!(this.#setting);
    const document = {
      version: 1,
      mode: 'enforce',
      identity: 'agent',
      upstream: 'counting-upstream',
      ...policy,
    };
    writeFileSync(join(this.state, 'policy.json'), JSON.stringify(document));
    await this.#subject.activate!(this.#setting);
  }

  get wrapper(): string[] {
    return commandFor(this.#subject, this.#setting, 'enforce');
  }

  /** Calls the tool once, over a connection of its own. */
  async call(command = this.wrapper): Promise<'ok' | 'error'> {
    const client = new Client({ name: 'evidence-client', version: '0.0.0' });
    const [file, ...args] = command;
    await client.connect(
      new StdioClientTransport({
        command: file!,
        args,
        env: this.#setting.env,
        stderr: 'ignore',
      }),
    );
    try {
      const { isError } = await client.callTool(remove);
      return isError === true ? 'error' : 'ok';
    } finally {
      await client.close();
    }
  }

  /** Sends the text of one call as it is, and returns the text of the answer. */
  async callWith(params: string): Promise<string> {
    const [file, ...args] = this.wrapper;
    const child = spawn(file!, args, {
      env: this.#setting.env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const ended = new Promise((resolve) => child.once('close', resolve));
    const lines = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    const ask = async (id: number, method: string, text: string) => {
      child.stdin.write(
        `{"jsonrpc":"2.0","id":${id},"method":"${method}","params":${text}}\n`,
      );
      for (;;) {
        const { value, done } = await lines.next();
        if (done) throw new Error('the wrapper ended without an answer');
        if ((JSON.parse(value) as { id?: unknown }).id === id) return value;
      }
    };
    const hello = {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'evidence-client', version: '0.0.0' },
    };
    try {
      await ask(1, 'initialize', JSON.stringify(hello));
      child.stdin.write(
        '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
      );
      return await ask(2, 'tools/call', params);
    } finally {
      child.stdin.end();
      await ended;
    }
  }

  /** Says yes to the one pending hold, with the local command. */
  async approveAsSameUser(): Promise<string> {
    const approvals = this.#subject.approvals!(this.#setting);
    const [hold] = await approvals.pending();
    if (hold === undefined) return 'for no hold';
    const { holdId } = hold;
    const by = { channel: 'same-user' } as const;
    const answer = { holdId, decision: 'approve', by } as const;
    return (await approvals.answer(answer)).outcome;
  }

  effects(): readonly Effect[] {
    return readEffects(this.#effectsFile).lines;
  }

  async export(): Promise<string[]> {
    const { stdout } = await this.#run('export', '--state', this.state);
    return stdout.split('\n').slice(0, -1);
  }

  /** What the trail says about calls. */
  async calls(): Promise<Body[]> {
    return (await this.export())
      .map((line) => (JSON.parse(line) as { body: Body }).body)
      .filter((body) => body['actionId'] !== undefined);
  }

  checkpoints(): string {
    return readFileSync(join(this.state, 'checkpoints.jsonl'), 'utf8');
  }

  /** What `verify` prints about these lines. */
  async verify(trail: readonly string[], checkpoints?: string) {
    const write = (content: string) => {
      const path = join(this.#dir, `${this.#files++}.jsonl`);
      writeFileSync(path, content);
      return path;
    };
    return this.#run(
      ...['verify', write(trail.map((line) => `${line}\n`).join(''))],
      ...['--public-key', join(this.state, 'keys', 'signing.pub')],
      ...(checkpoints ? ['--checkpoints', write(checkpoints)] : []),
    );
  }

  /** The files of the ledger, to be put back later. */
  copyLedger(): { restore: () => void } {
    const copy = join(this.#dir, 'copy');
    const files = () =>
      readdirSync(this.state).filter((name) => name.startsWith('ledger.db'));
    const kept = files();
    for (const name of kept) cpSync(join(this.state, name), join(copy, name));
    return {
      restore: () => {
        for (const name of files()) rmSync(join(this.state, name));
        for (const name of kept) {
          cpSync(join(copy, name), join(this.state, name));
        }
      },
    };
  }

  async #run(...args: string[]) {
    const child = spawn(process.execPath, [this.#cli, ...args], {
      env: this.#setting.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (text) => (stdout += String(text)));
    child.stderr.on('data', (text) => (stderr += String(text)));
    const code = await new Promise((done) => child.once('close', done));
    if (code !== 0 && stdout === '') {
      throw new Error(`mcpose-hold ${args[0]}: ${stderr}`);
    }
    return { code, stdout };
  }

  delete(): void {
    rmSync(this.#dir, { recursive: true, force: true });
  }
}

type Built = ConstructorParameters<typeof Place>[0];
/** What did not go as the document says, and the document is right when empty. */
type Problems = string[];

async function inPlace(
  built: Built,
  policy: CasePolicy,
  play: (place: Place, must: (holds: boolean, what: string) => void) => unknown,
  upstream?: string[],
): Promise<Problems> {
  const problems: Problems = [];
  const place = new Place(built, upstream);
  try {
    await place.setUp(policy);
    await play(place, (holds, what) => {
      if (!holds) problems.push(what);
    });
  } finally {
    place.delete();
  }
  return problems;
}

/** The names of the kinds, in order. */
const kinds = (bodies: readonly Body[]) =>
  bodies.map((body) => String(body['kind'])).join(', ');

export const MISSES: Readonly<
  Record<string, { title: string; play: (built: Built) => Promise<Problems> }>
> = {
  K1: {
    title: 'A call around the wrapper has its effect and leaves no record',
    play: (built) =>
      inPlace(built, toolsOf('deny'), async (place, must) => {
        must((await place.call(COUNTING)) === 'ok', 'the call did not succeed');
        const { length } = place.effects();
        must(length === 1, `the call had ${length} effects`);
        const records = kinds(await place.calls());
        must(records === '', `the trail has records of it: ${records}`);
      }),
  },

  K3: {
    title: 'What the client wrote before parsing is not seen',
    play: (built) =>
      inPlace(built, toolsOf('allow'), async (place, must) => {
        const answer = await place.callWith(
          '{"name":"volume_delete","arguments":{"id":"vol-1","id":"vol-2","size":9007199254740993}}',
        );
        must(!/"isError":true|"error"/.test(answer), `it said ${answer}`);
        const effects = place.effects().map((effect) => effect.arguments);
        must(
          effects.join() === '{"id":"vol-2","size":9007199254740992}',
          `the upstream was sent ${effects.join(' and ')}`,
        );
        const records = kinds(await place.calls());
        must(records === 'intent, outcome', `the trail says ${records}`);
      }),
  },

  K4: {
    title: 'Records after the newest outside checkpoint can go unnoticed',
    play: (built) =>
      inPlace(built, toolsOf('allow'), async (place, must) => {
        const before = await place.export();
        const checkpoints = place.checkpoints();
        await place.call();
        const after = await place.export();
        must(after.length > before.length, 'the call left no record');
        const { code, stdout } = await place.verify(before, checkpoints);
        must(
          code === 0 &&
            stdout.includes(`VERIFIED up to seq ${before.length - 1}\n`),
          `the verifier says ${stdout}`,
        );
      }),
  },

  K5: {
    title: 'An older ledger verifies, and its limits start from there again',
    play: (built) =>
      inPlace(
        built,
        {
          defaults: { repeatWindow: 0 },
          tools: {
            volume_delete: {
              effect: 'change',
              decision: 'allow',
              limits: ['deletes'],
            },
          },
          limits: {
            deletes: {
              quantity: { count: true },
              scope: { identity: true },
              window: '1d',
              max: '1',
            },
          },
        },
        async (place, must) => {
          const older = place.copyLedger();
          must((await place.call()) === 'ok', 'the first call was not sent');
          must((await place.call()) === 'error', 'the limit had no effect');
          older.restore();
          must((await place.call()) === 'ok', 'the limit was not back');
          const { length } = place.effects();
          must(length === 2, `there were ${length} effects`);
          const { code, stdout } = await place.verify(await place.export());
          must(
            code === 0 && stdout.includes('no outside checkpoint given'),
            `the verifier says ${stdout}`,
          );
        },
      ),
  },

  K6: {
    title:
      'The same user approves the call under the opt-in, and the trail says so',
    play: (built) =>
      inPlace(
        built,
        {
          defaults: { holdWait: '0s' },
          tools: { volume_delete: { effect: 'change', decision: 'ask' } },
          approval: { sameUser: 'allow-agent-may-approve-itself' },
        },
        async (place, must) => {
          must((await place.call()) === 'error', 'the call was not held');
          const answer = await place.approveAsSameUser();
          must(answer === 'recorded', `the approval was ${answer}`);
          must((await place.call()) === 'ok', 'the approved call was not sent');
          const { length } = place.effects();
          must(length === 1, `there were ${length} effects`);
          const approval = (await place.calls()).find(
            (body) => body['kind'] === 'approval',
          );
          must(
            approval?.['channel'] === 'same-user',
            `the trail says ${JSON.stringify(approval)}`,
          );
        },
      ),
  },

  K7: {
    title: 'An upstream that reports success without acting is believed',
    play: (built) =>
      inPlace(
        built,
        toolsOf('allow'),
        async (place, must) => {
          must((await place.call()) === 'ok', 'the client got an error');
          const { length } = place.effects();
          must(length === 0, `the upstream acted ${length} times`);
          const outcome = (await place.calls()).at(-1);
          must(
            outcome?.['outcome'] === 'succeeded',
            `the trail says ${JSON.stringify(outcome)}`,
          );
        },
        LYING,
      ),
  },

  K8: {
    title:
      'A tool declared as a read has effects with no intent and no friction',
    play: (built) =>
      inPlace(
        built,
        { tools: { volume_delete: { effect: 'read', decision: 'allow' } } },
        async (place, must) => {
          must((await place.call()) === 'ok', 'the call was not sent');
          must((await place.call()) === 'ok', 'the repeat was not sent');
          const { length } = place.effects();
          must(length === 2, `there were ${length} effects`);
          const records = kinds(await place.calls());
          must(records === 'read, read', `the trail says ${records}`);
        },
      ),
  },
};

/** What was found by playing the misses above, by id. */
export async function playMisses(built: Built): Promise<Map<string, Problems>> {
  const found = new Map<string, Problems>();
  for (const [id, { play }] of Object.entries(MISSES)) {
    found.set(id, await play(built));
  }
  return found;
}

/** Criterion P7, on those and on the cases of the kind `known-miss`. */
export function judgeMisses(
  played: ReadonlyMap<string, Problems>,
  results: readonly CaseResult[],
): Judged {
  const all = new Map(played);
  for (const { test, arms } of results) {
    if (test.kind !== 'known-miss') continue;
    all.set(
      test.id,
      Object.values(arms).flatMap(({ problems }) => [...problems]),
    );
  }
  const failures = [...all].flatMap(([id, problems]) =>
    problems.map(
      (problem) => `${id} does not miss as it is written: ${problem}`,
    ),
  );
  const isWhole = KNOWN_MISSES.every((id) => all.has(id));
  return {
    status: failures.length > 0 ? 'unmet' : isWhole ? 'met' : 'incomplete',
    judgedOn: all.size,
    failures,
  };
}
