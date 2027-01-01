import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { defineConfig } from 'vitest/config';
import config from './vitest.config.js';

/**
 * A mutant is done with at its first failing test, so the quick files go
 * first. Vitest runs the slow ones first, which took several times as long.
 */
class QuickestFirst extends BaseSequencer {
  override async sort(
    files: TestSpecification[],
  ): Promise<TestSpecification[]> {
    return (await super.sort(files)).reverse();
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
