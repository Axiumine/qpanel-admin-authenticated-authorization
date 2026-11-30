import './loadEnv.mts'

import * as Sentry from '@sentry/node'

import { loadFromInfisical } from './infisical.mts'
import { startSentry } from './observability.mts'
import { bootFailureMessage, createProcessDeps, watchUncaught } from './processHandlers.mts'

// Loaded by `node --import`, so the SDK's instrumentation is installed before any module it wraps runs. All the decisions are
// in `infisical.mts`, `observability.mts` and `processHandlers.mts`, which are tested: this file only calls them. An empty
// `DSN` initialises nothing.
//
// The handlers are installed here, not in `main.mts`: what nothing catches while the service's modules load ends the process the
// same way, with Sentry on or off.
const deps = createProcessDeps(process, Sentry)

watchUncaught(process, deps)
// Infisical, when its settings are there, fills what the environment and the env files left unset. ⚠️ It has to happen
// here: Node waits for a preloaded module before it evaluates `main.mts`'s imports, and koa-utils builds its Redis client
// from the environment as it is imported. A load that fails ends the process.
await loadFromInfisical(process.env, fetch, (line) => {
  console.info(line)
}).catch((error: unknown) => {
  console.error(bootFailureMessage(error))
  deps.exit(1)
})
startSentry(process.env, Sentry)
