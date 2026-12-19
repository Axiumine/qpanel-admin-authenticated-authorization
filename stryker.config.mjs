import { availableParallelism } from 'node:os'
import process from 'node:process'

// Every worker holds connections of its own to one database, and the app role may hold only so many: the limit is
// `CONNECTION LIMIT` of `qpanel_<env>_app` in qpanel-db-setup's `sql/bootstrap.sql`, shared by every suite on that database: 40.
// On CI the database belongs to the job, and gates.yml raises the role's limit and the server's `max_connections` to what the
// cores of the runner need (6 connections a worker and 8 spare), then hands the figure to this file. Nothing else raises it.
const RAISED_ROLE_CONNECTION_LIMIT = Number.parseInt(process.env.MUTATION_ROLE_CONNECTION_LIMIT ?? '', 10)
const APP_ROLE_CONNECTION_LIMIT = RAISED_ROLE_CONNECTION_LIMIT > 0 ? RAISED_ROLE_CONNECTION_LIMIT : 40
// The most one worker can hold at once (it runs one test file, one test, at a time): the pool of the test file (3,
// `openTestDatabase`) and the pool of the service a test starts beside it (3, DB_POOL_SIZE). No test takes a lock.
const CONNECTIONS_PER_WORKER = 3 + 3
// Left free. A workstation's `qpanel_test` is shared with the other repositories' suites, and 16 is two of them at their
// worst. On CI the database belongs to the job: the spare is for the sessions of killed workers the server still holds.
const SPARE_CONNECTIONS = process.env.CI ? 8 : 16
// 4 on a workstation, 5 on CI that did not raise the limit, one a core on CI that did (gates.yml).
const WORKERS_THE_DATABASE_ADMITS = Math.floor((APP_ROLE_CONNECTION_LIMIT - SPARE_CONNECTIONS) / CONNECTIONS_PER_WORKER)
// The cores to leave alone, so a workstation stays usable. A CI runner is dedicated to the job.
const SPARE_CORES = process.env.CI ? 0 : 4

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  vitest: { configFile: 'vitest.mutation.config.mts' },
  coverageAnalysis: 'perTest',
  // `json` is what scripts/mutation-infra-check.mjs reads, straight after the run (`yarn test:mutation`).
  reporters: ['clear-text', 'progress', 'html', 'json'],
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  /**
   * As many workers as the database admits (the arithmetic above), and no more than there are cores to give them.
   *
   * ⚠️ "It still scored 100" is **not** a measure of a good concurrency, and must not justify the next change. A test that
   * fails because the server refused its connection, or cancelled its statement, is recorded as a *killed* mutant: overload
   * shows up as a HIGH score, never as a red run. scripts/mutation-infra-check.mjs fails the gate on such a reason; raising
   * this limit means redoing the arithmetic, not trying whether the score still reads 100.
   *
   * The integration tests of every worker share one database and one Redis user. They are safe side by side because every run
   * mints its own Redis prefix and finds its own audit rows by a family id of its own; none writes the `admin` row.
   */
  concurrency: Math.max(1, Math.min(WORKERS_THE_DATABASE_ADMITS, availableParallelism() - SPARE_CORES)),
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
    /*
     * scripts/ is not listed: `mutate` names what the service ships. The gate's own tooling (coverage-audit.mjs,
     * mutation-infra*.mjs) runs around this run, not in it; mutation-infra.mjs is held to 100% coverage in
     * vitest.config.mts and test/unit/mutationInfra.test.mts pins every message it knows and every way it fails.
     */
  ]
}
