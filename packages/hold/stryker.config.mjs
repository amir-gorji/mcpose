// Stryker validates these options against its own schema at run time.
export default {
  packageManager: 'pnpm',
  testRunner: 'vitest',
  // pnpm's isolated node_modules defeats Stryker's plugin auto-discovery.
  plugins: ['@stryker-mutator/vitest-runner'],
  // Only the tests that run the code in their own process, see there.
  vitest: { configFile: 'vitest.mutation.config.ts' },
  // What decides, records and verifies. The score says nothing about the files
  // below: they are the command line, the protocol, the sockets, the texts for
  // a person and the flushes to disk. Most of their tests start the command as
  // a child process, where no mutant is active, so a mutant there would count
  // as survived whatever those tests check. A new file is mutated unless it is
  // added here.
  mutate: [
    'src/**/*.ts',
    '!src/__tests__/**',
    '!src/mcp/**',
    '!src/commands/**',
    '!src/approval/{desk,listener,notify,remote-desk}.ts',
    '!src/policy/draft.ts',
    '!src/{cli,command,confirm,index,lines,loopback,main,next-steps,operator}.ts',
    '!src/{activity,directory,run-card,sqlite-warning,state-dir,table,text}.ts',
  ],
  reporters: ['progress', 'clear-text'],
  incremental: true,
  incrementalFile: '.stryker-tmp/incremental.json',
  // The sandbox copy would sit two directories deeper than the package, which
  // breaks the relative `extends` in tsconfig.json and fails the dry run.
  inPlace: true,
  concurrency: 4,
  // Ratchet policy: raise-only, the same rule as the coverage thresholds in
  // vitest.config.ts. Lowering `break` requires an ADR-level justification.
  // Set to the measured baseline mutation score rounded down minus 2 points.
  // Measure on an idle machine: a concurrent Stryker run inflates the score by
  // turning survivors into timeouts, which count as killed.
  // Baseline on 2027-01-01: 87.61 (4128 killed, 37 timeout, 535 survived,
  // 54 no cov), measured from a clean incremental report when the
  // package joined the lane (#373). The first measurement was 82.97, before the
  // tests for the survivors in the approver checks, the verifier and the
  // rotation. floor(87.61) - 2 is 85.
  thresholds: { high: 90, low: 85, break: 85 },
};
