import './loadEnv.mts'

import * as Sentry from '@sentry/node'

import { startSentry } from './observability.mts'

// Loaded by `node --import`, so the SDK's instrumentation is installed before any module it wraps runs. All the decisions are
// in `observability.mts`, which is tested: this file only calls it. An empty `DSN` initialises nothing.
startSentry(process.env, Sentry)
