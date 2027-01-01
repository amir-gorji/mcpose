// The wrapper as `mcpose-hold wrap` builds it, except that it dies, or its
// upstream does, at the fault point named in CRASH_POINT. For tests only: it
// is not published, and nothing in src knows of it.
//
//   entry.ts <state dir> <server command>
//   entry.ts --approve <state dir> <hold>     an approver, who dies as well
//
// CRASH_DIST is the directory of the compiled sources.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  type Faults,
  ledgerWithFaults,
  type Point,
  upstreamWithFaults,
} from './faults.ts';

const {
  CRASH_DIST = '',
  CRASH_POINT,
  EFFECTS_FILE = '',
  UPSTREAM_PID_FILE = '',
} = process.env;
const load = (path: string): Promise<unknown> =>
  import(pathToFileURL(join(CRASH_DIST, path)).href);
const { loadKeys } = (await load(
  'keys.js',
)) as typeof import('../../src/keys.js');
const { openLedger } = (await load(
  'ledger/store.js',
)) as typeof import('../../src/ledger/store.js');
const { loadPolicy } = (await load(
  'policy/load.js',
)) as typeof import('../../src/policy/load.js');

const die = () => {
  process.kill(process.pid, 'SIGKILL');
  // Nothing more may happen, however long the signal takes.
  for (;;);
};
const killUpstream = () =>
  process.kill(Number(readFileSync(UPSTREAM_PID_FILE, 'utf8')), 'SIGKILL');
const killUpstreamOnceItActed = async () => {
  while (readFileSync(EFFECTS_FILE).length === 0) await delay(5);
  killUpstream();
};

const HOOKS: Record<Point, () => void> = {
  'before-hold': die,
  'after-hold': die,
  'during-approval': die,
  'before-commit': die,
  'during-commit': die,
  'after-commit': die,
  'after-write': die,
  'after-answer': die,
  'after-outcome': die,
  'upstream-before-answer': () => void killUpstreamOnceItActed(),
  'upstream-after-answer': killUpstream,
};
if (CRASH_POINT !== undefined && !Object.hasOwn(HOOKS, CRASH_POINT)) {
  throw new Error(`there is no fault point ${CRASH_POINT}`);
}
const point = CRASH_POINT as Point | undefined;
const faults: Faults = point ? { [point]: HOOKS[point] } : {};

const isApprover = process.argv[2] === '--approve';
const [stateDir = '', ...rest] = process.argv.slice(isApprover ? 3 : 2);
const policy = loadPolicy(stateDir);
const keys = loadKeys({ stateDir, env: {} });
const ledger = ledgerWithFaults(openLedger({ stateDir, keys }), faults);

if (isApprover) {
  const { approveAsDana } = await import('./approve.ts');
  await approveAsDana(CRASH_DIST, ledger, policy, rest[0]!);
} else {
  const { connectUpstream } = (await load(
    'mcp/upstream.js',
  )) as typeof import('../../src/mcp/upstream.js');
  const { runWrapper } = (await load(
    'mcp/wrapper.js',
  )) as typeof import('../../src/mcp/wrapper.js');
  const diagnose = (text: string) => void process.stderr.write(`${text}\n`);
  await runWrapper({
    policy,
    reload: () => loadPolicy(stateDir),
    ledger,
    keys,
    connect: async () =>
      upstreamWithFaults(
        await connectUpstream(rest, process.env, diagnose),
        faults,
      ),
    stopping: new AbortController().signal,
    diagnose,
  });
}
ledger.close();
