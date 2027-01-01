// Runs the crash harness by itself, and fails when criterion P5 does not hold.
//
//   pnpm --filter @mcpose/hold crash [--per-point <n>] [--random <n>] [--parallel <n>]
import { parseArgs } from 'node:util';
import { detailsOf } from '../scorecard.ts';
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
  process.stdout.write(
    [
      `P5  ${judged.status.toUpperCase()}  ${judged.judgedOn} runs in ${seconds} s`,
      ...detailsOf(judged),
      '',
    ].join('\n'),
  );
  process.exitCode = judged.status === 'unmet' ? 1 : 0;
} finally {
  remove();
}
