import './loadEnv.mts'

import * as Sentry from '@sentry/node'

import {
  bootFailureMessage,
  gracefulShutdown,
  listeningMessage,
  onUncaughtException,
  onUnhandledRejection,
  type ProcessDeps
} from './processHandlers.mts'
import { reportError } from './report.mts'
import { start } from './start.mts'

// The process entry point: wiring and nothing else. Every decision it makes lives in a module that is tested. It is the one
// file besides `instrument.mts` that coverage-exempt.txt names.
const deps: ProcessDeps = {
  exit: (code) => process.exit(code),
  report: reportError,
  flush: () => Sentry.flush(2000)
}

process.on('unhandledRejection', (reason) => void onUnhandledRejection(reason, deps))
process.on('uncaughtException', (error) => void onUncaughtException(error, deps))

try {
  const service = await start()

  console.info(listeningMessage(service.port, process.env['NODE_ENV']))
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
