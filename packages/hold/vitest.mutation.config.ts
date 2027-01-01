import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { defineConfig } from 'vitest/config';
import config from './vitest.config.js';

/** From the quickest of them to the slowest. All others are quick. */
const SLOW = [
  'engine',
  'recovery',
  'report',
  'resolve',
  'enforce',
  'repeats',
  'verify',
  'limits',
  'rotate',
  'hold',
].map((name) => `/${name}.test.ts`);

/**
 * A mutant is done with at its first failing test, so the quick files go
 * first. Vitest begins with the slow ones. The order is written down, because
 * a file that stops at a failure looks quick the next time.
 */
class QuickestFirst extends BaseSequencer {
  override sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const rank = ({ moduleId }: TestSpecification) =>
      SLOW.findIndex((name) => moduleId.endsWith(name));
    return Promise.resolve(
      [...files].sort(
        (a, b) => rank(a) - rank(b) || (a.moduleId < b.moduleId ? -1 : 1),
      ),
    );
  }
}

// The tests that can see a mutant. Stryker switches a mutant on in the process
// of the test, so a test that starts the command as a child process runs the
// original code there. Such a test would kill nothing and take seconds for
// every mutant that its setup passes through.
export default defineConfig({
  test: {
    ...config.test,
    include: ['src/__tests__/**/*.test.ts'],
    exclude: [
      'src/__tests__/wrap{,.*}.test.ts',
      'src/__tests__/{approve,endpoint,http,init,notify}.test.ts',
      // The transport, which the lane does not mutate.
      'src/__tests__/{http,upstream}.adapter.test.ts',
      'src/__tests__/{imports,sqlite-warning}.test.ts',
      // Its `beforeAll` passes through the whole package. Stryker takes what
      // runs outside of a test for static, and runs every test for it.
      'src/__tests__/tamper.test.ts',
    ],
    tagsFilter: ['!processes && !exhaustive'],
    sequence: { sequencer: QuickestFirst },
  },
});
