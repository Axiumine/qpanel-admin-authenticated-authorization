import './test/support/gateEnv.mts'

import { createRequire } from 'node:module'

import { defineConfig } from 'vitest/config'

// ⚠️ `graphql` must be the one file Node loads, in the sources, in the tests and in every dependency. It ships a CommonJS build
// (`main`, index.js) and an ES one (`module`, index.mjs): Vite resolves the ES one for the code it transforms, while
// `@axiumine/koa-utils` and Apollo Server, loaded by Node, get the CommonJS one. Two copies of `GraphQLError`, and an `instanceof`
// across them is false: a cookie error thrown by koa-utils would no longer be a `GraphQLError` to this service, in the tests only,
// because production runs under Node alone and has the one copy. Aliasing to what Node resolves makes the tests run what production runs.
const graphql = createRequire(import.meta.url).resolve('graphql')

// The config Stryker runs the suite under: the normal one minus the coverage block. Stryker drives its own per-test coverage
// instrumentation and would fight a v8 provider configured underneath it, and the `thresholds: { 100: true }` gate would fail the
// dry run the moment a mutant made a line unreachable, turning "this mutant survived" into "the whole run is red".
//
// ⚠️ Everything else is identical to vitest.config.mts. See stryker.config.mjs for the concurrency.
export default defineConfig({
  resolve: { alias: [{ find: /^graphql$/, replacement: graphql }] },
  test: {
    // `.mts` only: the property-based tests (test/property/*.ts) stay out, so that no random input decides whether a mutant dies.
    include: ['test/**/*.test.mts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    setupFiles: ['./vitest.testNames.mts', './test/support/setupEnv.mts']
  }
})
