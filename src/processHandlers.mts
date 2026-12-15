import type { EventEmitter } from 'node:events'

import type * as Sentry from '@sentry/node'

import { ENDPOINT } from './config.mts'
import { type Report, reportError } from './report.mts'

/** How long a process about to exit waits for the Sentry events it still holds. */
export const FLUSH_TIMEOUT_MS = 2000

/** What the handlers need of the process, injected: `main.mts` passes the real ones, a test passes recorders. */
export interface ProcessDeps {
  /** Ends the process. Never called more than once per event. */
  exit(code: number): void
  report: Report
  /** Waits for Sentry to send what it holds: nothing survives `process.exit()`, so an event reported just before it would be lost. */
  flush(): PromiseLike<unknown>
}

/** `ProcessDeps` over the process and the SDK: both entry points build theirs here. */
export function createProcessDeps(target: Pick<NodeJS.Process, 'exit'>, sdk: Pick<typeof Sentry, 'flush'>): ProcessDeps {
  return {
    exit: (code) => target.exit(code),
    report: reportError,
    flush: () => sdk.flush(FLUSH_TIMEOUT_MS)
  }
}

/**
 * Takes over what nothing caught, on `emitter` (the process): `onUnhandledRejection` and `onUncaughtException`, with a `DSN` or
 * without. Call it before anything that can fail.
 */
export function watchUncaught(emitter: Pick<EventEmitter, 'on'>, deps: ProcessDeps): void {
  emitter.on('unhandledRejection', (reason: unknown) => void onUnhandledRejection(reason, deps))
  emitter.on('uncaughtException', (error: unknown) => void onUncaughtException(error, deps))
}

/** The line printed once the port is bound: the address it is bound to, the port, the endpoint and the environment. */
export function listeningMessage(host: string, port: number, nodeEnv: string | undefined): string {
  return `Serving http://${host}:${String(port)}${ENDPOINT} for ${nodeEnv ?? 'unknown'}.`
}

/**
 * What the journal says when the service could not start: the class and the message. The one place a message is printed,
 * because an operator needs it ("Missing required environment variables: ..."), and what can fail here carries none of the
 * values: the configuration errors name variables, `createDatabase` and the Keygrip helpers throw fixed messages.
 */
export function bootFailureMessage(error: unknown): string {
  return `[fatal] the service could not start: ${error instanceof Error ? `${error.name}: ${error.message}` : 'a value that is not an Error was thrown'}`
}

/**
 * `SIGTERM` and `SIGINT`: stop accepting, let the requests in flight finish, close PostgreSQL and Redis, exit 0. A failure
 * on the way is reported and exits 1, so a supervisor sees a shutdown that did not finish cleanly.
 */
export async function gracefulShutdown(signal: string, service: { stop(): Promise<void> }, deps: ProcessDeps): Promise<void> {
  console.info(`${signal} received, shutting down gracefully...`)

  try {
    await service.stop()
    await deps.flush()
    deps.exit(0)
  } catch (error) {
    deps.report(error, 'shutdown failed')
    await deps.flush()
    deps.exit(1)
  }
}

/** A promise nobody handled: report it, flush, exit 1. The process is in a state nobody planned for. */
export async function onUnhandledRejection(reason: unknown, deps: ProcessDeps): Promise<void> {
  deps.report(reason, 'unhandled rejection')
  await deps.flush()
  deps.exit(1)
}

/** An exception nobody caught: the same. */
export async function onUncaughtException(error: unknown, deps: ProcessDeps): Promise<void> {
  deps.report(error, 'uncaught exception')
  await deps.flush()
  deps.exit(1)
}
