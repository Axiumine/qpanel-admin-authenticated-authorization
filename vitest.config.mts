import './test/support/gateEnv.mts'

import { createRequire } from 'node:module'

import { defineConfig } from 'vitest/config'

// ⚠️ `graphql` must be the one file Node loads, in the sources, in the tests and in every dependency. It ships a CommonJS build
// (`main`, index.js) and an ES one (`module`, index.mjs): Vite resolves the ES one for the code it transforms, while
// `@axiumine/koa-utils` and Apollo Server, loaded by Node, get the CommonJS one. Two copies of `GraphQLError`, and an `instanceof`
// across them is false: a cookie error thrown by koa-utils would no longer be a `GraphQLError` to this service, in the tests only,
// because production runs under Node alone and has the one copy. Aliasing to what Node resolves makes the tests run what production runs.
const graphql = createRequire(import.meta.url).resolve('graphql')

// One project, two folders of tests:
//
// test/unit/ runs with fakes: argument errors, every branch of the error mapping, the wiring of `start`, the HTTP surface over a
// listening server whose Redis and PostgreSQL are stand-ins. test/integration/ is the main event: the REAL refresh helpers over a
// REAL Redis cluster (as `qpanel_dev`, under `qpanel_dev:test:<run id>:`) and the audit write over a REAL PostgreSQL (`qpanel_test`,
// through DATABASE_URL_TEST). A mock only proves that a command was sent; the cluster is what shows a CROSSSLOT, a missing TTL or
// two requests that both claim one rotation.
//
// test/support/setupEnv.mts loads the workspace's shared env file into every worker before a test file's imports run: the Redis client
// of `@axiumine/koa-utils` is built from `process.env` the moment it is first imported.
//
// testTimeout / hookTimeout: 30000. The hooks open cluster connections, which is network I/O against real servers.
//
// ⚠️ Coverage is gated at 100% on all four metrics. Never lower it: a commit that needs a lower threshold needs a test instead.
export default defineConfig({
  resolve: { alias: [{ find: /^graphql$/, replacement: graphql }] },
  test: {
    // The `.ts` files are the property-based tests (fast-check). The extension is the one OpenSSF Scorecard's Fuzzing check
    // reads.
    include: ['test/**/*.test.mts', 'test/property/**/*.property.test.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    // `vitest.testNames.mts` caps how long a test's name may be: the mutation gate selects tests by name, and past a size it
    // cannot. See the file.
    setupFiles: ['./vitest.testNames.mts', './test/support/setupEnv.mts'],
    coverage: {
      provider: 'v8',
      /*
       * ⚠️ `include` is what makes the gate below mean anything. With no `include`, the v8 provider reports only the files a test
       * imported: a source file no suite loads is ABSENT from the report instead of listed at 0%, and `thresholds` reads 100% over
       * a set that quietly excludes it. A non-null `include` force-lists every file at 0% until it has a test.
       * scripts/coverage-audit.mjs, which runs after vitest in `yarn test:cov`, proves the list is complete.
       */
      // The two scripts are the mutation gate's infrastructure check: a gate that is wrong is silent, so it is covered too.
      include: ['src/**/*.mts', 'scripts/mutation-infra.mjs', 'scripts/mutation-infra-check.mjs'],
      /*
       * The two process entry points: wiring and nothing else. Everything they decide lives in modules that ARE covered.
       * Named file by file, never as a glob, so the next file added under src/ cannot be exempted by accident.
       * coverage-exempt.txt names them too, and the audit fails when the two lists disagree.
       */
      // scripts/mutation-infra-check.mjs is the same kind of wiring (a process exit code), run as a process by its test.
      exclude: ['src/main.mts', 'src/instrument.mts', 'scripts/mutation-infra-check.mjs'],
      reporter: ['text', 'text-summary', 'html', 'lcov'],
      thresholds: { 100: true }
    }
  }
})
