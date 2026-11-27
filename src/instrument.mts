import './loadEnv.mts'

import * as Sentry from '@sentry/node'

import { buildSentryOptions } from './sentryOptions.mts'

// Loaded by `node --import`, so the SDK's instrumentation is installed before any module it wraps runs. All the decisions are
// in `sentryOptions.mts`, which is tested: this file only calls them. An empty `DSN` initialises nothing.
const options = buildSentryOptions(process.env, Sentry.httpIntegration)

if (options !== undefined) Sentry.init(options)
