import { loadTestEnv } from './env.mts'

// A vitest `setupFile`: it runs in every test worker before the test file's own imports, which is the only moment that
// matters, because `@axiumine/koa-utils` builds its Redis client from `process.env` the moment it is first imported.
loadTestEnv()
