import './loadEnv.mts'

import * as Sentry from '@sentry/node'

import { bootFailureMessage, createProcessDeps, gracefulShutdown, listeningMessage } from './processHandlers.mts'
import { start } from './start.mts'

// The process entry point: wiring and nothing else. Every decision it makes lives in a module that is tested. It is the one
// file besides `instrument.mts` that coverage-exempt.txt names. `instrument.mts` has already installed the handlers of what
// nothing catches.
const deps = createProcessDeps(process, Sentry)

try {
  const service = await start()

  console.info(listeningMessage(service.host, service.port, process.env['NODE_ENV']))
  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM', service, deps))
  process.on('SIGINT', () => void gracefulShutdown('SIGINT', service, deps))
} catch (error) {
  // The exit code is the point: a service that never bound its port must not report a clean shutdown to systemd. Say it where
  // the journal is, then leave with 1. `start()` has already closed whatever it opened.
  console.error(bootFailureMessage(error))
  Sentry.captureException(error)
  await deps.flush()
  deps.exit(1)
}
