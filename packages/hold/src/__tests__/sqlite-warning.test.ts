import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { useBenches } from './wrap.helpers.js';

const newBench = useBenches();

it('a command does not say that SQLite is experimental', async () => {
  const bench = newBench();
  // On Node.js 22 this loads `node:sqlite` and would print the warning.
  const { code, stderr } = await bench.run([
    ...['policy', 'activate', '--state', bench.dir],
  ]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
});

it('a command still prints every other warning', async () => {
  const bench = newBench();
  const preload = join(bench.dir, 'preload.mjs');
  writeFileSync(
    preload,
    // Waits for the filter. If none comes, everything is printed.
    `const { emitWarning } = process;
    const until = performance.now() + 2_000;
    const timer = setInterval(() => {
      const isFiltered = process.emitWarning !== emitWarning;
      if (!isFiltered && performance.now() < until) return;
      clearInterval(timer);
      const warn = (...args) => process.emitWarning(...args);
      const named = (name, message) =>
        warn(Object.assign(new Error(message), { name }));
      warn('SQLite dropped-1', 'ExperimentalWarning');
      warn('SQLite dropped-2', { type: 'ExperimentalWarning' });
      named('ExperimentalWarning', 'SQLite dropped-3');
      warn('Something else kept-1', 'ExperimentalWarning');
      warn('SQLite kept-2', 'DeprecationWarning');
      warn('SQLite kept-3');
      named('OtherWarning', 'SQLite kept-4');
      warn('With a code kept-5', { type: 'Own', code: 'OWN1', detail: 'kept-6' });
    }, 1);`,
  );
  bench.env['NODE_OPTIONS'] = `--import=${pathToFileURL(preload).href}`;
  const { stderr } = await bench.run([
    ...['policy', 'activate', '--state', bench.dir],
  ]);
  expect(stderr).not.toContain('dropped');
  expect(stderr).toContain('[OWN1] Own: With a code kept-5');
  for (let i = 1; i <= 6; i++) expect(stderr).toContain(`kept-${i}`);
  expect(stderr.match(/SQLite/g)).toHaveLength(3);
});

it('importing the package changes nothing in the process', async () => {
  const { emitWarning } = process;
  await import('../index.js');
  expect(process.emitWarning).toBe(emitWarning);
});
