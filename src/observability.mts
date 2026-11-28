import type * as Sentry from '@sentry/node'
import { buildSentryOptions } from '@thedoctorweb_agency/qpanel-common/observability/sentry'

/** What starting Sentry takes of `@sentry/node`: `instrument.mts` hands in the SDK, a test its own. */
export type SentryApi = Pick<typeof Sentry, 'init' | 'httpIntegration' | 'onUnhandledRejectionIntegration'>

/**
 * Starts Sentry when the environment names a `DSN`, and does nothing otherwise: no event is built, nothing is sent and there is
 * no transport. Error reporting is optional. The options and the scrubber are qpanel-common's; what reaches it is what
 * `reportError` reports and a failed boot.
 *
 * ⚠️ **The SDK prints nothing of what nothing caught.** Its rejection handler is told `mode: 'none'` (by default it writes the
 * stack of the rejection to stderr, and this service never prints the message of an error), and its exception handler stays quiet
 * because the service's own listens too. `watchUncaught` (`processHandlers.mts`) logs it and ends the process: with the SDK's
 * handlers alone, a `DSN` would leave a rejection swallowed.
 */
export function startSentry(env: NodeJS.ProcessEnv, sentry: SentryApi): void {
  const options = buildSentryOptions({ dsn: env['DSN'], environment: env['NODE_ENV'] }, sentry.httpIntegration)

  if (options === undefined) return

  const quietRejections = sentry.onUnhandledRejectionIntegration({ mode: 'none' })

  sentry.init({ ...options, integrations: [...options.integrations, quietRejections] })
}
