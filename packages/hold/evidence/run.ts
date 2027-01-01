// Runs every case and writes the scorecard. See cases/README.md.
//
//   pnpm --filter @mcpose/hold scorecard
//   pnpm --filter @mcpose/hold scorecard --name <name> [--refusal <regexp>]
//     --out <file> -- <command> {upstream}
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { caseGroups, loadGroup } from './cases.ts';
import { FULL_SWEEP, judgeCrashes, sweep } from './crash/harness.ts';
import { type CaseResult, runCase } from './runner.ts';
import {
  hasFailed,
  type JudgedElsewhere,
  provenanceOf,
  render,
  scorecardOf,
  scorecardPath,
  writeScorecard,
} from './scorecard.ts';
import {
  type BuiltSubject,
  buildHold,
  commandSubject,
  packageVersion,
} from './subjects.ts';
import { judgeMisses, playMisses } from './known-misses/misses.ts';
import { judgeTampering } from './tamper/matrix.ts';
import { packageIn } from './tamper/reference.ts';

const REPOSITORY = join(import.meta.dirname, '..', '..', '..');

const { values, positionals: command } = parseArgs({
  // pnpm passes on the first `--` that is meant for itself.
  args: process.argv.slice(process.argv[2] === '--' ? 3 : 2),
  allowPositionals: true,
  options: {
    name: { type: 'string' },
    refusal: { type: 'string' },
    out: { type: 'string' },
  },
});
const isOther = command.length > 0;
if (isOther !== (values.name !== undefined) || (isOther && !values.out)) {
  throw new Error('another subject needs --name, --out and its command');
}

const version = packageVersion();
const provenance = provenanceOf(REPOSITORY);
const { subject, dist, remove }: BuiltSubject = isOther
  ? {
      subject: commandSubject(
        values.name!,
        command,
        values.refusal === undefined ? undefined : new RegExp(values.refusal),
      ),
      remove: () => {},
    }
  : buildHold();

let missed: Awaited<ReturnType<typeof playMisses>> | undefined;
const results: CaseResult[] = [];
const elsewhere: JudgedElsewhere = {};
try {
  // The trail and the misses are of this package, and of no other subject.
  if (dist) {
    elsewhere.P6 = await judgeTampering(await packageIn(dist));
    missed = await playMisses({ subject, dist });
  }
  for (const test of caseGroups().flatMap((group) => loadGroup(group))) {
    results.push(await runCase(test, subject));
  }
  // The harness is built into this package, so it judges no other subject.
  if (dist) elsewhere.P5 = judgeCrashes(await sweep(dist, FULL_SWEEP));
} finally {
  remove();
}
if (missed) elsewhere.P7 = judgeMisses(missed, results);

// The sources must still be the ones that the scorecard names.
if (JSON.stringify(provenanceOf(REPOSITORY)) !== JSON.stringify(provenance)) {
  throw new Error('no scorecard is written: the repository changed meanwhile');
}

const card = scorecardOf({
  subject,
  version,
  results,
  provenance,
  elsewhere,
});
const path = values.out
  ? resolve(process.env['INIT_CWD'] ?? '', values.out)
  : scorecardPath(REPOSITORY, version);
writeScorecard(path, card);
process.stdout.write(`${render(card)}\nwritten to ${path}\n`);
process.exitCode = hasFailed(card) ? 1 : 0;
