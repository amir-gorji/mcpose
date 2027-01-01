import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGroup } from './cases.ts';
import { type CaseResult, runCase } from './runner.ts';
import { judge } from './scorecard.ts';
import { type BuiltSubject, buildHold } from './subjects.ts';

/** Runs every case of a directory under cases/ against `mcpose-hold wrap`. */
export function testGroup(group: string): void {
  describe(`the cases of ${group}`, () => {
    const cases = loadGroup(group);
    const results: CaseResult[] = [];
    let hold: BuiltSubject;
    beforeAll(() => {
      hold = buildHold();
    }, 60_000);
    afterAll(() => hold.remove());

    for (const test of cases) {
      // The runner ends an arm that is over its budget, and says so.
      const timeout = (test.budgetMs ?? 30_000) + 30_000;
      it(`${test.id}: ${test.title}`, { timeout }, async () => {
        const result = await runCase(test, hold.subject);
        results.push(result);
        expect(Object.values(result.arms).flatMap((a) => a.problems)).toEqual(
          [],
        );
        expect(result.passed).toBe(true);
      });
    }

    it('meets the criteria P1 to P4 and P8', () => {
      const planned = cases.map(({ id }) => id);
      const { criteria } = judge(results, planned);
      expect(criteria).toMatchObject({
        P1: { status: 'met', failures: [] },
        P2: { status: 'met', failures: [] },
        P3: { status: 'met', failures: [] },
        P4: { status: 'met', failures: [] },
        P8: { status: 'met', failures: [] },
      });
    });
  });
}
