// Recomputes every table of the README from the committed logs.
//   npm run tables              rewrites the README
//   import { render }           used by the test that keeps them in step
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classify, HERE, isMain, readJsonl } from './lib.mjs';

const TRIALS = 20;
const FRAMEWORKS = ['ai-sdk', 'claude-agent-sdk', 'pi'];
const CLASSES = ['identical', 'changed', 'gave-up', 'looped', 'no-call'];
const log = (...path) => readJsonl(join(HERE, 'results', ...path));

const table = (head, rows) =>
  [head, head.map(() => '---'), ...rows].map((r) => `| ${r.join(' | ')} |`).join('\n');
const groupBy = (rows, key) => {
  const groups = new Map();
  for (const row of rows) groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);
  return [...groups.values()];
};

/** The longest hold that returned the reply, with every shorter hold also returning it. */
export function longestHold(runs) {
  let longest = 0;
  for (const run of runs.toSorted((a, b) => a.holdSeconds - b.holdSeconds)) {
    if (!run.reached) break;
    longest = run.holdSeconds;
  }
  return longest;
}

function timingTable(runs, calls) {
  const top = Math.max(...runs.map((r) => r.holdSeconds));
  const asked = new Set(calls.filter((c) => c.progressToken).map((c) => c.run));
  const cancelled = new Set(calls.filter((c) => c.event === 'cancelled').map((c) => c.run));
  const show = (seconds) => (seconds === top ? `${seconds} or more` : String(seconds));
  return table(
    [
      'Client or framework',
      'Version',
      'Settings',
      'Longest hold, no progress (s)',
      'Longest hold, progress every 5 s (s)',
      'Asks for progress',
      'First failure after (s)',
      'Cancels at the server',
    ],
    groupBy(runs, (r) => r.client + r.settings).map((rows) => {
      const lost = rows.filter((r) => !r.reached);
      return [
        rows[0].client,
        Object.entries(rows[0].versions)
          .map(([name, version]) => `\`${name}\` ${version}`)
          .join(', '),
        rows[0].settings,
        show(longestHold(rows.filter((r) => r.progressSeconds === 0))),
        show(longestHold(rows.filter((r) => r.progressSeconds > 0))),
        rows.some((r) => asked.has(r.run)) ? 'yes' : 'no',
        lost.length ? (Math.min(...lost.map((r) => r.elapsedMs)) / 1000).toFixed(1) : 'none',
        lost.length ? (lost.every((r) => cancelled.has(r.run)) ? 'yes' : 'no') : 'not applicable',
      ];
    }),
  );
}

/** Valid trials with their class. A failed trial is dropped unless it already looped. */
export function classifyTrials(trials, calls) {
  const byRun = Map.groupBy(calls, (c) => c.run);
  return trials
    .map((t) => ({ ...t, ...classify(byRun.get(t.run) ?? []) }))
    .filter((t) => !t.error || t.class === 'looped');
}

/** Share of identical retries for the better wording, or null while the matrix is incomplete. */
export function identicalShare(rows) {
  const models = [...new Set(rows.map((r) => r.model))];
  const cell = (f, m, w) =>
    rows.filter((r) => r.framework === f && r.model === m && r.wording === w).length;
  const complete =
    models.length >= 2 &&
    FRAMEWORKS.every((f) => models.every((m) => ['A', 'B'].every((w) => cell(f, m, w) >= TRIALS)));
  if (!complete) return null;
  return Math.max(
    ...['A', 'B'].map((w) => {
      const of = rows.filter((r) => r.wording === w);
      return of.filter((r) => r.class === 'identical').length / of.length;
    }),
  );
}

/** The decision rule of issue #331. `holds` has one longest hold per selected framework. */
export function decide(holds, share) {
  const tolerate = (seconds) => holds.filter((h) => h >= seconds).length;
  if (tolerate(30) < 2) return 'c';
  if (share === null) return 'open';
  if (share < 0.8) return 'b';
  return tolerate(45) >= 2 ? 'a' : 'not covered';
}

function modelTable(rows) {
  if (rows.length === 0) return 'No model runs are committed yet.';
  return table(
    ['Framework', 'Model', 'Wording', 'Trials', ...CLASSES, 'Changed keys'],
    groupBy(rows, (r) => [r.framework, r.model, r.wording].join('/')).map((cell) => [
      cell[0].framework,
      cell[0].model,
      cell[0].wording,
      cell.length,
      ...CLASSES.map((name) => cell.filter((r) => r.class === name).length),
      [...new Set(cell.flatMap((r) => r.changedKeys))].join(', ') || 'none',
    ]),
  );
}

function downloadsTable({ start, end, packages }) {
  return table(
    ['Project', 'Package counted', `Downloads, ${start} to ${end}`, 'Result'],
    packages.map((p) => [p.project, `\`${p.name}\``, p.downloads.toLocaleString('en-US'), p.result]),
  );
}

export function render() {
  const runs = log('timing', 'runs.jsonl');
  const rows = classifyTrials(log('model', 'trials.jsonl'), log('model', 'calls.jsonl'));
  const share = identicalShare(rows);
  const holds = FRAMEWORKS.map((f) =>
    longestHold(runs.filter((r) => r.framework === f && r.progressSeconds === 0)),
  );
  return {
    downloads: downloadsTable(
      JSON.parse(readFileSync(join(HERE, 'results', 'npm-downloads.json'), 'utf8')),
    ),
    timing: timingTable(runs, log('timing', 'calls.jsonl')),
    model: modelTable(rows),
    decision: table(
      ['Input to the rule', 'Value'],
      [
        ['Selected frameworks that tolerate a 30 second hold', holds.filter((h) => h >= 30).length],
        ['Selected frameworks that tolerate a 45 second hold', holds.filter((h) => h >= 45).length],
        [
          'Identical retry, better wording',
          share === null ? 'not measured' : `${(share * 100).toFixed(1)} percent`,
        ],
        ['Outcome', decide(holds, share)],
      ],
    ),
  };
}

export function fill(readme) {
  let text = readme;
  for (const [name, body] of Object.entries(render())) {
    const block = new RegExp(`(<!-- ${name}:start -->\\n)[\\s\\S]*?(<!-- ${name}:end -->)`);
    if (!block.test(text)) throw new Error(`README has no ${name} block`);
    text = text.replace(block, (_all, open, close) => `${open}${body}\n${close}`);
  }
  return text;
}

if (isMain(import.meta.url)) {
  const path = join(HERE, 'README.md');
  writeFileSync(path, fill(readFileSync(path, 'utf8')));
  console.log('README tables rewritten');
}
