import type { NodeOptions } from '@sentry/node'

/**
 * Keys removed wherever they appear in an event, matched exactly and case-insensitively: the credentials a request carries
 * and the client's address and user agent. The first line of defence is `dataCollection` below, which asks the SDK not to
 * collect them; this list is the second layer, for an SDK release that collects something again.
 */
const REMOVED_KEYS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'cookies',
  'set-cookie',
  'x-forwarded-for',
  'x-real-ip',
  'http.client_ip',
  'client.address',
  'net.peer.ip',
  'net.host.ip',
  'http.user_agent',
  'user-agent',
  'ip_address',
  'remote_addr',
  'http.query',
  'url.query',
  'keygrip_kek'
])

/**
 * Removes every `REMOVED_KEYS` entry (and every header the SDK turns into a span attribute) from a Sentry event, in place,
 * however deep it sits, and answers the same event. The request body, the cookies and the user are removed whole.
 *
 * TODO(common): the blueprint shares this as `sentryBeforeSend` of its common package. a later qpanel-common should carry one
 * for the four services, with the blueprint's exhaustive key list and tests; this is the minimum that keeps a token out.
 */
export function scrubSentryEvent<TEvent extends object>(event: TEvent): TEvent {
  const record = event as Record<string, unknown>

  delete record['request']
  delete record['user']
  scrub(record)

  return event
}

function scrub(node: unknown): void {
  if (typeof node !== 'object' || node === null) return

  for (const key of Object.keys(node)) {
    const record = node as Record<string, unknown>
    const lower = key.toLowerCase()

    if (REMOVED_KEYS.has(lower) || lower.startsWith('http.request.header.') || lower.startsWith('http.response.header.')) {
      delete record[key]
    } else {
      scrub(record[key])
    }
  }
}

/**
 * The options `Sentry.init` gets, or `undefined` while `DSN` is empty: no event is built, nothing is sent and there is no
 * transport. Error reporting is optional.
 *
 * ⚠️ **`dataCollection` names every category, and it must.** Supplying the option at all makes the SDK's base the fully
 * permissive set, so an omitted category is an enabled one. ⚠️ **No TLS option, ever**: a collector behind a private CA is
 * reached with `NODE_EXTRA_CA_CERTS`, from outside the process. ⚠️ **No `sendDefaultPii`.** Request bodies are never
 * collected (`maxIncomingRequestBodySize: 'none'`): on this service the body is the refresh mutation, and the cookie that
 * matters is a header.
 */
export function buildSentryOptions(
  env: NodeJS.ProcessEnv,
  httpIntegration: (options: { maxIncomingRequestBodySize: 'none' }) => unknown
): NodeOptions | undefined {
  if (!env['DSN']) return undefined

  return {
    dsn: env['DSN'],
    // `unknown` rather than `development` when unset: an unset NODE_ENV on a real deployment must not be labelled the one
    // thing it is least likely to be.
    environment: env['NODE_ENV'] ?? 'unknown',
    integrations: [httpIntegration({ maxIncomingRequestBodySize: 'none' })] as NodeOptions['integrations'],
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: false, response: false },
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: true, variables: false },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      stackFrameVariables: false,
      frameContextLines: 7
    },
    beforeSend: scrubSentryEvent,
    beforeSendTransaction: scrubSentryEvent
  } as NodeOptions
}
