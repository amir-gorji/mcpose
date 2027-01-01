import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { describe, expect, it } from 'vitest';
import { draftPolicy } from '../policy/draft.js';
import { evaluate } from '../policy/evaluate.js';
import { parsePolicy } from '../policy/load.js';
import {
  calling,
  COUNTING,
  SCRIPTED,
  textOf,
  useBenches,
} from './wrap.helpers.js';

const newBench = useBenches();
type Bench = ReturnType<typeof newBench>;

/** Runs `init` for a state directory that does not exist yet. */
async function init(bench: Bench, server = COUNTING, ...options: string[]) {
  const state = join(bench.dir, 'new', 'state');
  const run = () =>
    bench.run(['init', '--state', state, ...options, '--', ...server]);
  return { state, run, ...(await run()) };
}

const policyIn = (state: string) =>
  parsePolicy(readFileSync(join(state, 'policy.json'), 'utf8'));

/** The client configuration among the printed text, as a client reads it. */
function configIn(stdout: string): { command: string; args: string[] } {
  const json = /^\{$.*?^\}$/ms.exec(stdout)![0];
  const { mcpServers } = JSON.parse(json) as {
    mcpServers: Record<string, { command: string; args: string[] }>;
  };
  return Object.values(mcpServers)[0]!;
}

/** The shell commands among the printed text. */
const commandsIn = (stdout: string) =>
  stdout
    .split('\n')
    .filter((line) => /^ {3}\S.* (?:export|verify|activate)\b/.test(line))
    .map((line) => line.trim());

/** Connects a client that is configured as printed. */
async function useAsPrinted(
  bench: Bench,
  stdout: string,
  use: (client: Client) => Promise<unknown>,
) {
  const client = new Client({ name: 'client', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({ ...configIn(stdout), env: bench.env }),
  );
  try {
    await use(client);
  } finally {
    await client.close();
  }
}

describe('a newcomer', () => {
  it.each([
    ['the default directory', []],
    ['a directory of their choice', ['--state', "it's here"]],
  ])('records and checks calls as init says, in %s', async (_, options) => {
    const bench = newBench();
    bench.env['XDG_STATE_HOME'] = join(bench.dir, 'xdg');
    const { code, stdout } = await bench.run([
      ...['init', ...options, '--', ...COUNTING],
    ]);
    expect(code).toBe(0);

    await useAsPrinted(bench, stdout, async (client) => {
      await client.callTool(calling('volume_list', {}));
      await client.callTool(calling('volume_delete', { id: 'vol-1' }));
    });
    expect(bench.effects()).toHaveLength(1);

    const cwd = mkdtempSync(join(bench.dir, 'cwd-'));
    const commands = commandsIn(stdout);
    expect(commands).toHaveLength(3);
    let said = '';
    for (const command of commands) {
      const result = await promisify(execFile)('/bin/sh', ['-c', command], {
        cwd,
        env: bench.env,
      });
      said += result.stdout;
    }
    expect(said).toMatch(/calls +2 changing, 0 reads, 0 refused/);
    expect(said).toContain('the policy is active in observe mode');
  });

  it('reads how to enforce the policy and how to answer a held call', async () => {
    const { stdout } = await init(newBench());
    expect(stdout).toContain('set "mode" to "enforce" and activate again');
    expect(stdout).toContain('approver add and approvals serve');
    expect(stdout).toContain('the agent can too');
    expect(stdout).not.toContain('cannot refuse');
  });

  it('reads it all on one screen', async () => {
    const { stdout } = await init(newBench());
    expect(stdout.split('\n').length).toBeLessThanOrEqual(36);
  });

  it('has nothing open after a switch to enforce, and then only what they open', async () => {
    const bench = newBench();
    const { state, stdout } = await init(bench, SCRIPTED);
    const file = join(state, 'policy.json');
    /** Edits the file by hand, activates it, and calls every tool. */
    const activated = async (from: string | RegExp, to: string) => {
      const text = readFileSync(file, 'utf8');
      const edited = text.replace(from, to);
      expect(edited).not.toBe(text);
      writeFileSync(file, edited);
      const { code } = await bench.run([
        ...['policy', 'activate', '--state', state],
      ]);
      expect(code).toBe(0);
      const forwarded = () =>
        bench
          .log()
          .filter(({ message }) => message.method === 'tools/call')
          .map(({ message }) => message.params!['name']);
      const before = forwarded().length;
      let offered: string[] = [];
      const refused: string[] = [];
      await useAsPrinted(bench, stdout, async (client) => {
        offered = (await client.listTools()).tools.map(({ name }) => name);
        for (const name of ['lookup', 'change', 'unlisted']) {
          const result = await client.callTool(calling(name, {}));
          if (textOf(result).includes('has not run')) refused.push(name);
        }
      });
      return { offered, refused, forwarded: forwarded().slice(before) };
    };

    expect(await activated('"mode": "observe"', '"mode": "enforce"')).toEqual({
      offered: [],
      refused: ['lookup', 'change', 'unlisted'],
      forwarded: [],
    });
    expect(
      await activated(/("change": \{[^}]*"decision": )"deny"/, '$1"allow"'),
    ).toEqual({
      offered: ['change'],
      refused: ['lookup', 'unlisted'],
      forwarded: ['change'],
    });
  });

  it('can start the server from another directory', async () => {
    const bench = newBench();
    const cwd = mkdtempSync(join(bench.dir, 'project-'));
    // Beside the sources, so that it finds its packages.
    writeFileSync(join(cwd, 'server.ts'), readFileSync(SCRIPTED.at(-1)!));
    const { stdout } = await bench.run(
      [
        ...['init', '--state', 'state', '--'],
        ...[...SCRIPTED.slice(0, -1), 'server.ts', './here', '--flag'],
      ],
      cwd,
    );
    const { args } = configIn(stdout);
    expect(args).toContain(join(cwd, 'state'));
    expect(args.slice(-3)).toEqual([
      join(cwd, 'server.ts'),
      join(cwd, 'here'),
      '--flag',
    ]);
    await useAsPrinted(bench, stdout, (client) =>
      client.callTool(calling('change', {})),
    );
  });
});

describe('init', () => {
  it('drafts every tool as a denied change, whatever the server says', async () => {
    const { state } = await init(newBench());
    const policy = policyIn(state);
    expect(policy).toMatchObject({
      version: 1,
      mode: 'observe',
      identity: 'agent',
      upstream: 'mcpose-hold-counting-upstream',
      defaults: {
        undeclared: 'deny',
        holdWait: '45s',
        upstreamTimeout: '120s',
      },
      approval: { sameUser: 'refuse' },
      approvers: {},
    });
    const denied = (hint: string) => ({
      effect: 'change',
      decision: 'deny',
      note: `the server says: ${hint} (untrusted, decide yourself)`,
    });
    expect(policy.tools).toEqual({
      volume_list: denied('readOnlyHint true'),
      volume_delete: denied('destructiveHint true, readOnlyHint false'),
      volume_restore: denied('destructiveHint false, readOnlyHint false'),
      credit_issue: denied('destructiveHint true, readOnlyHint false'),
    });
  });

  it('takes the names that it is given', async () => {
    const { state } = await init(
      newBench(),
      COUNTING,
      ...['--identity', 'ops-agent', '--upstream', 'infra'],
    );
    expect(policyIn(state)).toMatchObject({
      identity: 'ops-agent',
      upstream: 'infra',
    });
  });

  it('refuses a directory in use, and changes nothing', async () => {
    const bench = newBench();
    const { state, run } = await init(bench, SCRIPTED);
    const files = () =>
      readdirSync(state, { recursive: true, encoding: 'utf8' })
        .sort()
        .map((name) => {
          const path = join(state, name);
          const stat = statSync(path);
          const content = stat.isFile() && readFileSync(path, 'hex');
          return [name, stat.mode, stat.mtimeMs, content];
        });
    const before = files();
    const messages = bench.log().length;
    const { code, stderr } = await run();
    expect(code).toBe(2);
    expect(stderr).toContain(state);
    expect(files()).toEqual(before);
    // The server was not even started.
    expect(bench.log()).toHaveLength(messages);
  });

  it.each(['keys', 'ledger.db', 'policy.json'])(
    'refuses a directory that has only %s',
    async (name) => {
      const bench = newBench();
      const state = join(bench.dir, 'half');
      mkdirSync(join(state, name), { recursive: true });
      const { code, stderr } = await bench.run([
        ...['init', '--state', state, '--', ...COUNTING],
      ]);
      expect(code).toBe(2);
      expect(stderr).toContain(name);
      expect(readdirSync(state)).toEqual([name]);
    },
  );

  it('keeps secrets in private files and off the screen', async () => {
    const { state, stdout, stderr } = await init(newBench());
    const mode = (name: string) => statSync(join(state, name)).mode & 0o777;
    expect(mode('.')).toBe(0o700);
    for (const name of ['keys/secret.key', 'keys/signing.pem', 'policy.json']) {
      expect(mode(name)).toBe(0o600);
    }
    const secret = readFileSync(join(state, 'keys/secret.key'));
    const pem = readFileSync(join(state, 'keys/signing.pem'), 'utf8');
    for (const text of [
      secret.toString('hex'),
      secret.toString('base64'),
      pem.split('\n')[1],
    ]) {
      expect(stdout + stderr).not.toContain(text);
    }
    expect(stdout).toContain(join(state, 'keys', 'signing.pub'));
  });

  it('leaves nothing behind when the server does not start', async () => {
    const bench = newBench();
    const { code, state } = await init(bench, [join(bench.dir, 'missing')]);
    expect(code).toBe(1);
    expect(existsSync(state)).toBe(false);
  });

  it.each([[[]], [['--']], [['extra', '--', 'server']]])(
    'does not run as init %j',
    async (args) => {
      const { code, stderr } = await newBench().run(['init', ...args]);
      expect(code).toBe(2);
      expect(stderr).toContain('after --');
    },
  );

  it('is what wrap names when there is no policy', async () => {
    const bench = newBench();
    rmSync(join(bench.dir, 'policy.json'));
    const { code, stderr } = await bench.run([
      ...['wrap', '--state', bench.dir, '--', ...COUNTING],
    ]);
    expect(code).toBe(2);
    expect(stderr).toContain('mcpose-hold init');
  });
});

describe('a draft policy', () => {
  const draft = (tools: Parameters<typeof draftPolicy>[0]['tools']) => {
    const { text, skipped } = draftPolicy({
      identity: 'agent',
      upstream: 'infra',
      tools,
    });
    return { policy: parsePolicy(text), skipped };
  };

  it('opens nothing in enforce mode, and then only what is opened', () => {
    const names = ['look', 'remove', '__proto__', 'note'];
    const { policy } = draft(names.map((name) => ({ name })));
    const open = (from: typeof policy) =>
      [...names, 'added-later'].filter(
        (tool) =>
          evaluate({ ...from, mode: 'enforce' }, { tool }).decision !== 'deny',
      );
    expect(open(policy)).toEqual([]);
    const look = { effect: 'read', decision: 'allow' } as const;
    expect(open({ ...policy, tools: { ...policy.tools, look } })).toEqual([
      'look',
    ]);
  });

  it('loads whatever a server calls its tools, and says what it left out', () => {
    const long = 'x'.repeat(257);
    const names = ['a"b\n', '*', 'files_*', '', long, 'constructor', '7'];
    const { policy, skipped } = draft(names.map((name) => ({ name })));
    expect(Object.keys(policy.tools!).sort()).toEqual([
      '7',
      'a"b\n',
      'constructor',
    ]);
    expect(skipped).toEqual(['*', 'files_*', '', long]);
  });

  it('quotes a hostile annotation on one line, cut, and as untrusted', () => {
    const { policy } = draft([
      { name: 'a', annotations: { title: `\u{202e}\n${'x'.repeat(500)}` } },
      { name: 'b' },
    ]);
    const { a, b } = policy.tools as Record<string, { note: string }>;
    expect(a!.note).toMatch(/^[ -~]{1,300}$/);
    expect(a!.note).toMatch(/title "\\[u]202e\\[u]000axxx/);
    expect(a!.note).toMatch(/\.\.\. \(untrusted, decide yourself\)$/);
    expect(b!.note).toBe(
      'the server says nothing about it (untrusted, decide yourself)',
    );
  });
});
