import { ENDPOINT } from './config.mts'
import type { Report } from './report.mts'

/** What the handlers need of the process, injected: `main.mts` passes the real ones, a test passes recorders. */
export interface ProcessDeps {
  /** Ends the process. Never called more than once per event. */
  exit(code: number): void
  report: Report
  /** Waits for Sentry to send what it holds: nothing survives `process.exit()`, so an event reported just before it would be lost. */
  flush(): Promise<unknown>
}

/** The line printed once the port is bound. `*` is accurate: the server binds every interface. */
export function listeningMessage(port: number, nodeEnv: string | undefined): string {
  return `Serving http://*:${String(port)}${ENDPOINT} for ${nodeEnv ?? 'unknown'}.`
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
