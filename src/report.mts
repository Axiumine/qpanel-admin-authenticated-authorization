import * as Sentry from '@sentry/node'

/** Where a failure nobody can act on from the response goes: the process log and, when `DSN` is set, Sentry. */
export type Report = (error: unknown, what: string) => void

/**
 * Logs one line and hands the error to Sentry (a no-op while `DSN` is empty and the SDK was never initialised).
 *
 * ⚠️ **The log line names the error's class and says what failed; it never prints a message.** An error from a driver can
 * quote a host or a statement, and the line goes to a journal that outlives the process. Sentry gets the error without its words
 * either: `withholdText` (`observability.mts`) takes them out, and qpanel-common's scrubber keeps request data out of the rest.
 */
export const reportError: Report = (error, what) => {
  console.error(`[error] ${what}: ${error instanceof Error ? error.name : 'a value that is not an Error was thrown'}`)
  Sentry.captureException(error)
}
