import { describe, expect, it, vi } from 'vitest'

import { buildSentryOptions, scrubSentryEvent } from '../../src/sentryOptions.mts'

const DSN = 'https://public@collector.example/1'

/** Every `dataCollection` category, written out here and not imported: supplying the option at all makes the SDK's base the permissive set, so a category missing from the init object is a category switched on. */
const EXPECTED_DATA_COLLECTION = {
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
}

const REMOVED_KEYS = [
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
]

describe('buildSentryOptions', () => {
  it.each([
    ['unset', {}],
    ['empty', { DSN: '' }]
  ])('answers undefined when DSN is %s: nothing is initialised, nothing is sent', (_label, env) => {
    const httpIntegration = vi.fn()

    expect(buildSentryOptions(env, httpIntegration)).toBeUndefined()
    expect(httpIntegration).not.toHaveBeenCalled()
  })

  it('builds the options of a service that reports: the DSN, the environment and the HTTP integration without request bodies', () => {
    const httpIntegration = vi.fn((options: unknown) => ({ name: 'Http', options }))
    const options = buildSentryOptions({ DSN, NODE_ENV: 'production' }, httpIntegration)

    expect(options).toMatchObject({ dsn: DSN, environment: 'production' })
    expect(httpIntegration).toHaveBeenCalledTimes(1)
    expect(httpIntegration).toHaveBeenCalledWith({ maxIncomingRequestBodySize: 'none' })
    expect(options?.integrations).toEqual([{ name: 'Http', options: { maxIncomingRequestBodySize: 'none' } }])
  })

  it('labels an unset NODE_ENV unknown, never development', () => {
    expect(buildSentryOptions({ DSN }, vi.fn())?.environment).toBe('unknown')
  })

  it('names every dataCollection category and switches on only the GraphQL document', () => {
    expect((buildSentryOptions({ DSN }, vi.fn()) as { dataCollection: unknown }).dataCollection).toEqual(
      EXPECTED_DATA_COLLECTION
    )
  })

  it('sets no TLS option and no sendDefaultPii', () => {
    const options = buildSentryOptions({ DSN }, vi.fn()) as Record<string, unknown>

    expect(Object.keys(options).sort()).toEqual([
      'beforeSend',
      'beforeSendTransaction',
      'dataCollection',
      'dsn',
      'environment',
      'integrations'
    ])
  })

  it('scrubs both errors and transactions with the same function', () => {
    const options = buildSentryOptions({ DSN }, vi.fn())

    expect(options?.beforeSend).toBe(scrubSentryEvent)
    expect(options?.beforeSendTransaction).toBe(scrubSentryEvent)
  })
})

describe('scrubSentryEvent', () => {
  it('answers the same event it was given', () => {
    const event = { message: 'x' }

    expect(scrubSentryEvent(event)).toBe(event)
  })

  it('removes the request and the user whole', () => {
    const event = { message: 'x', request: { url: 'https://h/?token=1', headers: {} }, user: { id: '1' } }

    expect(scrubSentryEvent(event)).toEqual({ message: 'x' })
  })

  it.each(REMOVED_KEYS)('removes %s wherever it sits, in any case', (key) => {
    const event = {
      contexts: { trace: { data: { [key]: 'secret', keep: 'kept' } } },
      breadcrumbs: [{ data: { [key.toUpperCase()]: 'secret', keep: 'kept' } }],
      extra: { deep: { deeper: [{ [key]: 'secret', keep: 'kept' }] } }
    }

    expect(scrubSentryEvent(event)).toEqual({
      contexts: { trace: { data: { keep: 'kept' } } },
      breadcrumbs: [{ data: { keep: 'kept' } }],
      extra: { deep: { deeper: [{ keep: 'kept' }] } }
    })
  })

  it('removes every header the SDK turns into a span attribute, by prefix', () => {
    const event = {
      spans: [
        {
          data: {
            'http.request.header.x-custom': 'a',
            'http.response.header.content-type': 'b',
            'HTTP.REQUEST.HEADER.X-Upper': 'c',
            'http.request.method': 'POST',
            'http.response.status_code': 200
          }
        }
      ]
    }

    expect(scrubSentryEvent(event)).toEqual({
      spans: [{ data: { 'http.request.method': 'POST', 'http.response.status_code': 200 } }]
    })
  })

  it('matches names exactly, so a key that merely contains one is kept', () => {
    const event = { data: { 'x-cookie-consent': 'yes', authorization_status: 'ok', 'http.request.method': 'GET' } }

    expect(scrubSentryEvent(event)).toEqual(event)
  })

  it('walks through null and primitive values without failing', () => {
    const event = { a: null, b: 'text', c: 1, d: true, e: undefined, f: [null, 2, 'x'] }

    expect(scrubSentryEvent(event)).toEqual(event)
  })

  it('removes a credential whose value is an object, without descending into it first', () => {
    const event = { data: { cookie: { refresh_token: 'secret' }, other: { authorization: 'secret', fine: 1 } } }

    expect(scrubSentryEvent(event)).toEqual({ data: { other: { fine: 1 } } })
  })
})
