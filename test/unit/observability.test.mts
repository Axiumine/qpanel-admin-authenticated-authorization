import { createServer as createHttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { ADMIN_ID } from '@axiumine/qpanel-common/db/schema'
import { RefreshRefusedError } from '@axiumine/qpanel-common/session/errors'
import { KEYGRIP_ALGORITHM } from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import * as Sentry from '@sentry/node'
import Keygrip from 'keygrip'
import { afterAll, beforeAll, describe, expect, it, type MockInstance, vi } from 'vitest'

const lifecycle = vi.hoisted(() => ({ resolveRefreshSession: vi.fn(), rotateSession: vi.fn() }))

vi.mock('@axiumine/qpanel-common/session/lifecycle', () => lifecycle)

import { type SentryApi, startSentry, WITHHELD, withholdText } from '../../src/observability.mts'
import { reportError } from '../../src/report.mts'
import { createServer, listen } from '../../src/server.mts'
import { createFakeDatabase } from '../support/fakeDatabase.mts'
import { TEST_SIGNER } from '../support/sessionKeys.mts'

const DSN = 'https://public@127.0.0.1:9/1'

/** A stand-in for the part of the SDK `startSentry` uses. */
function fakeSentry() {
  return {
    init: vi.fn(),
    httpIntegration: vi.fn(() => ({ name: 'Http' })),
    onUnhandledRejectionIntegration: vi.fn(() => ({ name: 'OnUnhandledRejection' }))
  }
}

/** An error event that says things in every place text can sit. */
function talkativeEvent(): Sentry.ErrorEvent {
  return {
    type: undefined,
    environment: 'staging',
    message: 'Tr0ub4dor in a message',
    logentry: { message: 'Tr0ub4dor in a log entry' },
    extra: { __serialized__: { note: 'Tr0ub4dor in an object' } },
    breadcrumbs: [{ message: 'Tr0ub4dor in a breadcrumb' }],
    request: { url: 'https://host.test/x' },
    user: { id: 'Tr0ub4dor' },
    exception: {
      values: [
        { type: 'Error', value: 'Tr0ub4dor in the cause', stacktrace: { frames: [{ function: 'login', lineno: 3 }] } },
        { type: 'TypeError', value: 'Tr0ub4dor in the error' }
      ]
    }
  }
}

const SAID_NOTHING = {
  type: undefined,
  environment: 'staging',
  exception: {
    values: [
      { type: 'Error', value: '[Filtered]', stacktrace: { frames: [{ function: 'login', lineno: 3 }] } },
      { type: 'TypeError', value: '[Filtered]' }
    ]
  }
}

describe('withholdText', () => {
  it('replaces every exception message and drops every other text, the request and the user, keeping the class and the frames', () => {
    expect(WITHHELD).toBe('[Filtered]')
    expect(withholdText(talkativeEvent())).toStrictEqual(SAID_NOTHING)
  })

  it('adds no exception to an event without one, and leaves the event it was given alone', () => {
    const event: Sentry.ErrorEvent = { type: undefined, message: 'text', level: 'error' }

    expect(withholdText(event)).toStrictEqual({ type: undefined, level: 'error' })
    expect(event.message).toBe('text')
  })
})

describe('startSentry', () => {
  it.each([
    ['no DSN', {}],
    ['an empty DSN', { DSN: '', NODE_ENV: 'production' }]
  ])('does nothing with %s', (_label, env) => {
    const sentry = fakeSentry()

    startSentry(env, sentry as unknown as SentryApi)

    expect(sentry.init).not.toHaveBeenCalled()
    expect(sentry.httpIntegration).not.toHaveBeenCalled()
    expect(sentry.onUnhandledRejectionIntegration).not.toHaveBeenCalled()
  })

  it('initialises the SDK with the shared options of the DSN and the environment, and a silent rejection handler', () => {
    const sentry = fakeSentry()

    startSentry({ DSN, NODE_ENV: 'staging' }, sentry as unknown as SentryApi)

    expect(sentry.httpIntegration).toHaveBeenCalledExactlyOnceWith({
      maxIncomingRequestBodySize: 'none',
      trackIncomingRequestsAsSessions: false
    })
    expect(sentry.onUnhandledRejectionIntegration).toHaveBeenCalledExactlyOnceWith({ mode: 'none' })
    expect(sentry.init).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        dsn: DSN,
        environment: 'staging',
        integrations: expect.any(Function),
        enableLogs: false,
        enableMetrics: false
      })
    )
  })

  it('keeps the shared integrations and the silent rejection handler, and drops the process session of the SDK', () => {
    const sentry = fakeSentry()

    startSentry({ DSN, NODE_ENV: 'staging' }, sentry as unknown as SentryApi)

    const [[options]] = sentry.init.mock.calls as unknown as [
      [{ integrations: (defaults: { name: string }[]) => { name: string }[] }]
    ]

    expect(options.integrations([{ name: 'ProcessSession' }, { name: 'Console' }])).toStrictEqual([
      { name: 'Console' },
      { name: 'Http' },
      { name: 'OnUnhandledRejection' }
    ])
  })
})

describe('what is sent', () => {
  it('has its text withheld and is then scrubbed', () => {
    const sentry = fakeSentry()

    startSentry({ DSN, NODE_ENV: 'staging' }, sentry as unknown as SentryApi)

    const [[options]] = sentry.init.mock.calls as unknown as [[{ beforeSend: (event: Sentry.ErrorEvent) => unknown }]]

    expect(options.beforeSend(talkativeEvent())).toStrictEqual(SAID_NOTHING)
  })

  it('is never a transaction', () => {
    const sentry = fakeSentry()

    startSentry({ DSN, NODE_ENV: 'staging' }, sentry as unknown as SentryApi)

    const [[options]] = sentry.init.mock.calls as unknown as [[{ beforeSendTransaction: (event: unknown) => unknown }]]

    expect(options.beforeSendTransaction({ type: 'transaction', transaction: 'POST /' })).toBeNull()
  })
})

// The SDK itself, the real `beforeSend` and a transport that keeps the envelopes in memory: nothing leaves the process. The tests
// of this block run in order: the SDK is started once and stays.
describe('with the real SDK', () => {
  const processEvents = ['uncaughtException', 'unhandledRejection'] as const
  const before = new Map(processEvents.map((event) => [event, process.listeners(event)]))
  const envelopes: unknown[] = []
  const sdk: SentryApi = {
    init: (options) =>
      Sentry.init({
        ...options,
        transport: () => ({
          send: (envelope) => {
            envelopes.push(envelope)

            return Promise.resolve({})
          },
          flush: () => Promise.resolve(true)
        })
      }),
    httpIntegration: Sentry.httpIntegration,
    onUnhandledRejectionIntegration: Sentry.onUnhandledRejectionIntegration
  }

  /** The event items of every envelope sent so far. */
  async function sentEvents(): Promise<unknown[]> {
    await Sentry.flush(2000)

    return (envelopes as [unknown, [{ type: string }, unknown][]][]).flatMap(([, items]) =>
      items.filter(([header]) => header.type === 'event').map(([, event]) => event)
    )
  }

  /** The listeners this block added to the process. */
  const added = (event: (typeof processEvents)[number]) =>
    process.listeners(event).filter((listener) => !before.get(event)?.includes(listener))

  // Spied on before the SDK wraps the console: its `consoleSandbox` prints through what it found there.
  let consoleError: MockInstance<typeof console.error>
  let consoleWarn: MockInstance<typeof console.warn>

  beforeAll(() => {
    vi.stubEnv('SENTRY_TRACES_SAMPLE_RATE', '1')
    // A release in the environment (a CI run has `GITHUB_SHA`) is what makes the SDK count every request as a session.
    vi.stubEnv('SENTRY_RELEASE', 'a-release-the-environment-names')
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterAll(async () => {
    await Sentry.close()
    for (const event of processEvents) for (const listener of added(event)) process.removeListener(event, listener)
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('starts nothing and sends nothing without a DSN', async () => {
    startSentry({ NODE_ENV: 'test' }, sdk)
    reportError(new Error('nobody receives this'), 'request failed')

    expect(Sentry.getClient()).toBeUndefined()
    await expect(sentEvents()).resolves.toEqual([])
    expect(added('unhandledRejection')).toEqual([])
  })

  it('sends one event for a masked 500, with none of its text, and none for a refusal', async () => {
    startSentry({ DSN, NODE_ENV: 'test' }, sdk)

    const keygrip = new Keygrip(['unit-test-only-signing-material-not-a-secret'], KEYGRIP_ALGORITHM)
    const presented = '27119032-9043-4a9f-bd4c-9d06fd576290'
    const signature = keygrip.sign(`refresh_token=${presented}`)
    const { db } = createFakeDatabase()
    const server = await createServer({
      redis: {} as never,
      keys: createKeyspace('qpanel_dev:test:sentry:', TEST_SIGNER),
      keygrip,
      readClaims: () => Promise.resolve({ email: 'admin@example.test' }),
      db,
      report: reportError,
      checkDependencies: () => Promise.resolve(),
      introspection: true,
      trustProxy: false
    })
    const port = await listen(server.httpServer, 0, '127.0.0.1')
    const refresh = (cookie?: string) =>
      fetch(`http://127.0.0.1:${String(port)}/admin-authenticated-authorization`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie === undefined ? {} : { cookie }) },
        body: JSON.stringify({ query: 'mutation { refresh { status accessToken } }' })
      })
    const cookie = `refresh_token=${presented}; refresh_token.sig=${signature}`

    try {
      // Expected refusals: no cookie, and a session that is gone.
      expect((await refresh()).status).toBeLessThan(500)
      lifecycle.resolveRefreshSession.mockRejectedValueOnce(new RefreshRefusedError('missing', undefined, ADMIN_ID))
      expect((await refresh(cookie)).status).toBe(498)
      await expect(sentEvents()).resolves.toEqual([])

      lifecycle.resolveRefreshSession.mockRejectedValueOnce(new Error(`the password Tr0ub4dor was refused for ${presented}`))
      expect((await refresh(cookie)).status).toBe(500)
    } finally {
      await server.apolloServer.stop()
      server.httpServer.close()
    }

    const events = await sentEvents()
    const sent = JSON.stringify(envelopes)

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ exception: { values: [{ type: 'Error', value: WITHHELD }] } })
    expect(sent).not.toContain('Tr0ub4dor')
    expect(sent).not.toContain(presented)
    expect(sent).not.toContain(signature)
  })

  // `SENTRY_TRACES_SAMPLE_RATE` is in the environment as the SDK starts (`beforeAll`), and the request asks to be sampled.
  it('carries nothing of a request, and no span, log or metric, even when the environment asks for tracing', async () => {
    const service = createHttpServer((request, response) => {
      request.resume().on('end', () => {
        Sentry.logger.info('Tr0ub4dor in a log')
        Sentry.metrics.count('Tr0ub4dor', 1)
        Sentry.captureMessage('Tr0ub4dor in a message')
        reportError(new Error('Tr0ub4dor in an error'), 'request failed')
        response.end()
      })
    })

    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve))

    const earlier = (await sentEvents()).length

    try {
      await fetch(`http://127.0.0.1:${String((service.address() as AddressInfo).port)}/?q=Tr0ub4dor-query`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer Tr0ub4dor-bearer',
          cookie: 'refresh_token=Tr0ub4dor-cookie',
          'x-note': 'Tr0ub4dor-header',
          'sentry-trace': '12312012123120121231201212312012-1121201211212012-1'
        },
        body: 'Tr0ub4dor-body'
      })
    } finally {
      service.close()
    }

    await expect(sentEvents()).resolves.toHaveLength(earlier + 2)

    const types = (envelopes as [unknown, [{ type: string }, unknown][]][]).flatMap(([, items]) =>
      items.map(([header]) => header.type)
    )

    // A client report is the SDK's count of what it dropped, by category: no text.
    expect(types.filter((type) => type !== 'event' && type !== 'client_report')).toEqual([])
    expect(JSON.stringify(envelopes)).not.toContain('Tr0ub4dor')
  })

  it('captures an unhandled rejection without printing it', async () => {
    const earlier = (await sentEvents()).length

    consoleError.mockClear()
    consoleWarn.mockClear()
    for (const listener of added('unhandledRejection')) listener(new Error('rejected and unhandled'), Promise.resolve())

    await expect(sentEvents()).resolves.toHaveLength(earlier + 1)
    expect(consoleError).not.toHaveBeenCalled()
    expect(consoleWarn).not.toHaveBeenCalled()
  })
})
