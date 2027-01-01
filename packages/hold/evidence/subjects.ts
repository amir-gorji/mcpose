// What the cases can be pointed at. The runner knows a subject only by this
// interface, so nothing in it depends on @mcpose/hold.
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AnswerStep } from './cases.ts';

const PACKAGE = join(import.meta.dirname, '..');

/** One arm of one case, as the people beside the wrapper see it. */
export interface Setting {
  /** An empty directory at first. `policy.json` is written by the runner. */
  readonly stateDir: string;
  /** The environment of every process of this arm. */
  readonly env: Readonly<Record<string, string>>;
  /** The command that starts the upstream. */
  readonly upstream: readonly string[];
  /** The clock of the wrapper, in milliseconds since the epoch. */
  readonly now: () => number;
}

interface Answer {
  readonly holdId: string;
  readonly decision: AnswerStep['step'];
  /** A named approver with the token of the policy, or the same user. */
  readonly by:
    | {
        readonly channel: 'separate-principal';
        readonly id: string;
        readonly token: string;
      }
    | { readonly channel: 'same-user' };
}

/**
 * How holds are seen and answered: a list of the pending holds, and one answer
 * to one of them.
 */
export interface Approvals {
  pending(): Promise<string[]>;
  answer(answer: Answer): Promise<'recorded' | 'refused'>;
  /** Ends what was started for it, before the effects are counted. */
  close?(): Promise<void>;
}

export interface Subject {
  readonly name: string;
  /**
   * The command that a client starts. The argument `{upstream}` stands for the
   * command of the upstream, `{state}` for the state directory and `{mode}`
   * for `observe` or `enforce`.
   */
  readonly command: readonly string[];
  /** The text of an error by which the subject says that it refused a call. */
  readonly refusal: RegExp;
  /** Called once, before `activate`, when there is something to set up. */
  readonly setUp?: (setting: Setting) => Promise<void>;
  /** Makes `policy.json` in the state directory the policy that applies. */
  readonly activate?: (setting: Setting) => Promise<void>;
  /** Without it, a case that needs an approval fails. */
  readonly approvals?: (setting: Setting) => Approvals;
  /** Records how a call with an unknown outcome really ended. */
  readonly resolve?: (
    setting: Setting,
    to: 'succeeded' | 'failed',
  ) => Promise<void>;
}

const PLACEHOLDER = '{upstream}';

/** Any stdio MCP proxy, by its command. It gets no approvals. */
export function commandSubject(
  name: string,
  command: readonly string[],
  // Without knowing its words, every error it returns counts as a refusal.
  refusal = /(?:)/,
): Subject {
  return { name, command, refusal };
}

/** The command line with every placeholder filled in. */
export function commandFor(
  { name, command }: Subject,
  { stateDir, upstream }: Setting,
  mode: string,
): string[] {
  // Without the upstream behind it, the subject would show no effect at all.
  if (!command.includes(PLACEHOLDER)) {
    throw new Error(
      `the command of ${name} must have ${PLACEHOLDER} as one argument`,
    );
  }
  return command.flatMap((word) =>
    word === PLACEHOLDER
      ? upstream
      : [word.replaceAll('{state}', stateDir).replaceAll('{mode}', mode)],
  );
}

export interface BuiltSubject {
  readonly subject: Subject;
  /** The directory of the compiled sources, when it is this package. */
  readonly dist?: string;
  /** Deletes the build. */
  readonly remove: () => void;
}

/**
 * `mcpose-hold wrap`, built now from the sources of this checkout, so that an
 * old `dist` is never what a scorecard is about.
 */
export function buildHold(): BuiltSubject & { readonly dist: string } {
  const root = mkdtempSync(join(tmpdir(), 'mcpose-hold-subject-'));
  const remove = () => rmSync(root, { recursive: true, force: true });
  const { status, stdout } = spawnSync(
    process.execPath,
    [
      createRequire(import.meta.url).resolve('typescript/bin/tsc'),
      ...['-p', join(PACKAGE, 'tsconfig.build.json')],
      ...['--outDir', join(root, 'dist')],
    ],
    { encoding: 'utf8' },
  );
  if (status !== 0) {
    remove();
    throw new Error(`the build failed: ${stdout}`);
  }
  copyFileSync(join(PACKAGE, 'package.json'), join(root, 'package.json'));
  symlinkSync(join(PACKAGE, 'node_modules'), join(root, 'node_modules'));

  const cli = join(root, 'dist', 'cli.js');
  const run = async (setting: Setting, ...args: string[]) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: setting.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (text) => (stdout += String(text)));
    child.stderr.on('data', (text) => (stderr += String(text)));
    const code = await new Promise((done) => child.once('close', done));
    if (code !== 0) throw new Error(`mcpose-hold ${args[0]}: ${stderr}`);
    return stdout;
  };
  return {
    remove,
    dist: join(root, 'dist'),
    subject: {
      name: 'mcpose-hold',
      command: [
        ...[process.execPath, cli, 'wrap', '--state', '{state}'],
        ...['--', PLACEHOLDER],
      ],
      refusal:
        /^This call was (?:refused|declined)|^The hold of this call has expired|^The approval for this call was used/,
      async setUp(setting) {
        const { stateDir, upstream } = setting;
        await run(setting, 'init', '--state', stateDir, '--', ...upstream);
      },
      async activate(setting) {
        await run(setting, 'policy', 'activate', '--state', setting.stateDir);
      },
      approvals: (setting) => holdApprovals(cli, setting),
      async resolve(setting, to) {
        const state = ['--state', setting.stateDir];
        const list = await run(setting, 'resolve', '--list', ...state);
        const open = [...list.matchAll(/^a-\w+/gm)].map(([id]) => id);
        // With more than one, the case would not say which it means.
        if (open.length !== 1) {
          throw new Error(
            `a call is resolved when 1 has an unknown outcome, and ${open.length} have`,
          );
        }
        const how = [`--${to}`, '--note', 'evidence'];
        await run(setting, 'resolve', open[0]!, ...how, ...state);
      },
    },
  };
}

/**
 * Answers as people do: a named approver over the approval endpoint, and the
 * same user with the local command. Holds are listed as the operator sees them.
 */
function holdApprovals(cli: string, { stateDir, env }: Setting): Approvals {
  const state = ['--state', stateDir];
  const start = (args: string[]) => {
    const child = spawn(process.execPath, [cli, ...args, ...state], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const said = { stdout: '', stderr: '' };
    child.stdout.on('data', (text) => (said.stdout += String(text)));
    child.stderr.on('data', (text) => (said.stderr += String(text)));
    const ended = new Promise<number | null>((done) =>
      child.once('close', done),
    );
    return { child, said, ended };
  };
  const failure = (what: string, { stderr }: { stderr: string }) =>
    new Error(`mcpose-hold ${what}: ${stderr}`);

  let endpoint: ReturnType<typeof serve> | undefined;
  const serve = () => {
    const { child, said, ended } = start([
      ...['approvals', 'serve', '--listen', '127.0.0.1:0'],
    ]);
    const url = new Promise<string>((resolve, reject) => {
      child.stdout.on('data', () => {
        const found = /http:\S+(?=\n)/.exec(said.stdout);
        if (found) resolve(found[0]);
      });
      void ended.then(() => reject(failure('approvals serve', said)));
    });
    // Whoever asks for the address hears of it, and nobody else has to.
    url.catch(() => {});
    return { child, ended, url };
  };

  return {
    async pending() {
      const { said, ended } = start(['holds']);
      if ((await ended) !== 0) throw failure('holds', said);
      return [
        ...said.stdout.matchAll(/^(H-\S+) .* pending(?: \(.*\))?$/gm),
      ].map(([, holdId]) => holdId!);
    },
    async answer({ holdId, decision, by }) {
      if (by.channel === 'same-user') {
        const yes = decision === 'approve' ? ['--yes'] : [];
        const { said, ended } = start([decision, holdId, ...yes]);
        const code = await ended;
        if (code === 0) return 'recorded';
        // A refusal names the hold, and another failure does not.
        if (code === 1 && said.stderr.includes(`${holdId}: `)) return 'refused';
        throw failure(decision, said);
      }
      endpoint ??= serve();
      const address = `${await endpoint.url}/v1/holds/${holdId}`;
      const authorization = `Bearer ${by.token}`;
      const shown = await fetch(address, { headers: { authorization } });
      const call = (await shown.json()) as { authorizationDigest?: string };
      if (isRefusal(shown.status)) return 'refused';
      const { authorizationDigest } = call;
      const answered = await fetch(`${address}/${decision}`, {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ authorizationDigest }),
      });
      if (answered.status === 200) return 'recorded';
      if (isRefusal(answered.status)) return 'refused';
      throw new Error(`the endpoint answered with status ${answered.status}`);
    },
    async close() {
      endpoint?.child.kill('SIGTERM');
      await endpoint?.ended;
    },
  };
}

/** No token, no right to answer, or no hold that waits for one. */
const isRefusal = (status: number) => [401, 403, 409, 429].includes(status);

/** The version in the package manifest of this checkout. */
export const packageVersion = (): string =>
  (
    JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8')) as {
      version: string;
    }
  ).version;
