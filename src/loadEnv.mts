import { loadEnvFiles } from './env.mts'

// A module of its own so that it can be the FIRST import of an entry point: ES module imports evaluate in order, and
// `@axiumine/koa-utils` builds its Redis client from `process.env` the moment it is imported.
loadEnvFiles()
