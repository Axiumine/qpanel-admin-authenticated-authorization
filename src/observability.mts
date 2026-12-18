import { buildSentryOptions } from '@axiumine/qpanel-common/observability/sentry'
import type * as Sentry from '@sentry/node'

/** What replaces the message of every exception that is sent. */
export const WITHHELD = '[Filtered]'

// TODO(common): move `withholdText` into qpanel-common (`observability/sentry`), in place of every service's copy.
/**
 * An event without anything an error or a library said in words, and without the request and the user: no message of an
 * exception, no message, extra or breadcrumb. What is left says what kind of failure it was and where: the exception's class, the
 * stack frames, the runtime (parent ADR-028).
 *
 * ⚠️ **qPanel is a credential vault, so no error text is sent.** A message can quote whatever the service was handed, and
 * qpanel-common's scrubber removes only what has a name or a shape it knows: a bare password has neither.
 */
export function withholdText(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  const sent: Sentry.ErrorEvent = { ...event }
  const values = event.exception?.values

  delete sent.message
  delete sent.logentry
  delete sent.extra
  delete sent.breadcrumbs
  delete sent.request
  delete sent.user
  if (values !== undefined) sent.exception = { values: values.map((exception) => ({ ...exception, value: WITHHELD })) }

  return sent
}

/** What starting Sentry takes of `@sentry/node`: `instrument.mts` hands in the SDK, a test its own. */
export type SentryApi = Pick<typeof Sentry, 'init' | 'httpIntegration' | 'onUnhandledRejectionIntegration'>

/**
 * Starts Sentry when the environment names a `DSN`, and does nothing otherwise: no event is built, nothing is sent and there is
 * no transport. Error reporting is optional. The options and the scrubber are qpanel-common's; what reaches it is what
 * `reportError` reports and a failed boot. `withholdText` runs before the scrubber on every error event, whoever captured it (this
 * service, koa-utils' Redis client and error handler, the SDK's own handlers).
 *
 * ⚠️ **The SDK prints nothing of what nothing caught.** Its rejection handler is told `mode: 'none'` (by default it writes the
 * stack of the rejection to stderr, and this service never prints the message of an error), and its exception handler stays quiet
 * because the service's own listens too. `watchUncaught` (`processHandlers.mts`) logs it and ends the process: with the SDK's
 * handlers alone, a `DSN` would leave a rejection swallowed.
 */
export function startSentry(env: NodeJS.ProcessEnv, sentry: SentryApi): void {
  // TODO(common): `buildSentryOptions` should switch sessions off itself. A release in the environment (`SENTRY_RELEASE`, or `GITHUB_SHA` in CI)
  // makes the SDK count every request as a session and open one for the process, and send both: not an error, and not what ADR-028 allows.
  const options = buildSentryOptions({ dsn: env['DSN'], environment: env['NODE_ENV'] }, (httpOptions) =>
    sentry.httpIntegration({ ...httpOptions, trackIncomingRequestsAsSessions: false })
  )

  if (options === undefined) return

  const quietRejections = sentry.onUnhandledRejectionIntegration({ mode: 'none' })

  sentry.init({
    ...options,
    integrations: (defaults) => [
      ...defaults.filter(({ name }) => name !== 'ProcessSession'),
      ...options.integrations,
      quietRejections
    ],
    beforeSend: (event) => options.beforeSend(withholdText(event)),
    // No tracing: `SENTRY_TRACES_SAMPLE_RATE` alone would turn it on, and `withholdText` never reads a transaction.
    beforeSendTransaction: () => null
  })
}
