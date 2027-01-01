// Runs the crash harness by itself, and fails when criterion P5 does not hold.
//
//   pnpm --filter @mcpose/hold crash [--per-point <n>] [--random <n>] [--parallel <n>]
import { parseArgs } from 'node:util';
import { buildHold } from '../subjects.ts';
import { FULL_SWEEP, judgeCrashes, sweep } from './harness.ts';

const { values } = parseArgs({
  // pnpm passes on the first `--` that is meant for itself.
  args: process.argv.slice(process.argv[2] === '--' ? 3 : 2),
  options: {
    'per-point': { type: 'string', default: String(FULL_SWEEP.perPoint) },
    random: { type: 'string', default: String(FULL_SWEEP.random) },
    parallel: { type: 'string' },
  },
});

const started = performance.now();
const { dist, remove } = buildHold();
try {
  const size = {
    perPoint: Number(values['per-point']),
    random: Number(values.random),
  };
  const parallel = values.parallel ? Number(values.parallel) : undefined;
  const judged = judgeCrashes(await sweep(dist, size, parallel));
  const seconds = Math.round((performance.now() - started) / 1000);
  console.table(judged.counts);
  for (const failure of judged.failures) console.log(failure);
  console.log(`P5 ${judged.status}: ${judged.judgedOn} runs in ${seconds} s`);
  process.exitCode = judged.status === 'unmet' ? 1 : 0;
} finally {
  remove();
}
