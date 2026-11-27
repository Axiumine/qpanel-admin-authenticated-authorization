/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  vitest: { configFile: 'vitest.mutation.config.mts' },
  coverageAnalysis: 'perTest',
  reporters: ['clear-text', 'progress', 'html'],
  /**
   * 4, and the number is a budget, not a tuning accident. Every integration file opens its own connections to the Redis cluster and
   * to PostgreSQL (qpanel_test_app is limited to 40 sessions, shared by every service's tests), and every run mints its own key
   * prefix, so two workers never touch the same key. More workers would turn the connection limit, not a mutant, into the reason
   * a test fails, and a failing test reads as a killed mutant: overload shows up as a HIGH score, never as a red run.
   */
  concurrency: 4,
  timeoutMS: 120000,
  // Mutation score is a push gate: `break` fails the run (exit 1) below this score, which is what .githooks/pre-push keys off.
  // Never lower it to make a run pass: add the missing assertion.
  thresholds: { high: 100, low: 95, break: 100 },
  /**
   * Copied into the sandbox for no reason, or worse. Stryker's always-ignored list covers only `node_modules`, `.git`, `/reports`,
   * `*.tsbuildinfo`, `/stryker.log` and `.stryker-tmp`, and `ignorePatterns` itself defaults to empty. `.qodana/` runs to tens of
   * megabytes, and the env file holds the credentials of the test datastores: keeping it out of the sandbox keeps it out of one
   * more place. The tests find it again by walking up from the sandbox to this repo (test/support/env.mts).
   */
  ignorePatterns: ['.qodana', 'coverage', '.env', '.env.*'],
  mutate: [
    'src/**/*.mts',
    /*
     * The two process entry points: wiring and nothing else, as vitest.config.mts says. Killing a mutant in them would take a test
     * that spawns the process only to assert on its exit code.
     */
    '!src/main.mts',
    '!src/instrument.mts'
  ]
}
