// A failure here means the package now covers this case, so remove it from the
// known-misses document and then remove the test.
//
// The document is docs/hold/known-misses.md. Each test asserts that a class of
// case still gets past the package, so that the document cannot drift from the
// code. K2 and K6 are data, under cases/known-misses. All eight are
// automated: for K7 there is an upstream that lies.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { loadGroup } from './cases.ts';
import { type CaseResult, runCase } from './runner.ts';
import { type BuiltSubject, buildHold } from './subjects.ts';
import { judgeMisses, KNOWN_MISSES, MISSES } from './known-misses/misses.ts';

const cases = loadGroup('known-misses');
const played = new Map<string, string[]>();
const results: CaseResult[] = [];
let hold: BuiltSubject & { dist: string };
beforeAll(() => {
  hold = buildHold();
}, 60_000);
afterAll(() => hold.remove());

it('the document names the same misses', () => {
  const document = readFileSync(
    join(import.meta.dirname, '../../../docs/hold/known-misses.md'),
    'utf8',
  );
  const named = [...document.matchAll(/^## (K\d+)\. /gm)].map(([, id]) => id);
  expect(named).toEqual(KNOWN_MISSES);
  expect([...Object.keys(MISSES), ...cases.map(({ id }) => id)].sort()).toEqual(
    KNOWN_MISSES,
  );
});

it.each(Object.entries(MISSES))(
  '%s still misses: $title',
  { timeout: 90_000 },
  async (id, { play }) => {
    const problems = await play(hold);
    played.set(id, problems);
    expect(problems).toEqual([]);
  },
);

it.each(cases)(
  '$id still misses: $title',
  { timeout: 90_000 },
  async (test) => {
    const result = await runCase(test, hold.subject);
    results.push(result);
    expect(Object.values(result.arms).flatMap((a) => a.problems)).toEqual([]);
  },
);

it('meets criterion P7, and not with a miss that is gone or not played', () => {
  expect(judgeMisses(played, results)).toMatchObject({
    status: 'met',
    judgedOn: KNOWN_MISSES.length,
  });
  expect(judgeMisses(played, []).status).toBe('incomplete');
  const gone = new Map([...played, ['K1', ['the call had 0 effects']]]);
  expect(judgeMisses(gone, results)).toMatchObject({
    status: 'unmet',
    failures: ['K1 does not miss as it is written: the call had 0 effects'],
  });
});
