import './loadEnv.mts'

import * as Sentry from '@sentry/node'

import { startSentry } from './observability.mts'
import { createProcessDeps, watchUncaught } from './processHandlers.mts'

// Loaded by `node --import`, so the SDK's instrumentation is installed before any module it wraps runs. All the decisions are
// in `observability.mts` and `processHandlers.mts`, which are tested: this file only calls them. An empty `DSN` initialises
// nothing.
//
// The handlers are installed here, not in `main.mts`: what nothing catches while the service's modules load ends the process the
// same way, with Sentry on or off.
watchUncaught(process, createProcessDeps(process, Sentry))
startSentry(process.env, Sentry)
