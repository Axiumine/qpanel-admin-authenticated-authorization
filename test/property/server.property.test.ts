// Property-based tests of the endpoint as a stranger reaches it: any cookie, header and body. The server is the real one; its
// Redis only records that it was reached. Left out of the mutation run on purpose (vitest.mutation.config.mts).
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { createServer, listen, type ServerDeps } from '../../src/server.mts'
import { createFakeDatabase } from '../support/fakeDatabase.mts'
import { TEST_SIGNER } from '../support/sessionKeys.mts'
import { cookieHeader, headerText, keygrip, SIGNATURES } from './cookies.ts'

const REFRESH = JSON.stringify({ query: 'mutation { refresh { status accessToken } }' })

const reached: string[] = []
const redis = new Proxy(
  {},
  {
    get: (_target, command) => {
      reached.push(String(command))
      return undefined
    }
  }
)
const report = vi.fn()
const { db, queries } = createFakeDatabase()
const deps: ServerDeps = {
  redis: redis as ServerDeps['redis'],
  keys: createKeyspace('qpanel_dev:test:property:', TEST_SIGNER),
  keygrip,
  readClaims: () => Promise.reject(new Error('a request without a signed cookie read the admin')),
  db,
  report,
  checkDependencies: () => Promise.resolve(),
  introspection: false,
  trustProxy: true
}

let server: Awaited<ReturnType<typeof createServer>>
let url = ''

beforeAll(async () => {
  server = await createServer(deps)
  url = `http://127.0.0.1:${String(await listen(server.httpServer, 0, '127.0.0.1'))}/admin-authenticated-authorization`
})
afterAll(async () => {
  await server.apolloServer.stop()
})

// No cookie in these requests is a genuine pair: a signature, where there is one, is dropped before sending.
const forged = fc.option(
  cookieHeader.map((cookie) => SIGNATURES.reduce((text, signature) => text.replaceAll(signature, 'forged'), cookie)),
  { nil: undefined }
)
const headers = fc
  .record({
    cookie: forged,
    authorization: fc.option(
      fc.oneof(
        headerText,
        fc.uuid().map((uuid) => `Bearer access:${uuid}`)
      ),
      { nil: undefined }
    ),
    'x-forwarded-for': fc.option(headerText, { nil: undefined }),
    'user-agent': fc.option(headerText, { nil: undefined })
  })
  .map((all) => Object.fromEntries(Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== undefined)))

function expectNothingReached(): void {
  expect(reached).toEqual([])
  expect(queries).toEqual([])
  expect(report).not.toHaveBeenCalled()
}

describe('refresh without a signed cookie', () => {
  it('is refused with 401, 412 or 499 before Redis or PostgreSQL is reached', async () => {
    await fc.assert(
      fc.asyncProperty(headers, async (sent) => {
        const response = await fetch(url, {
          method: 'POST',
          headers: { ...sent, 'content-type': 'application/json' },
          body: REFRESH
        })

        expect([401, 412, 499]).toContain(response.status)
        expect(response.headers.getSetCookie()).toEqual([])
        expect(await response.text()).not.toMatch(/accessToken":"|node_modules|\.mts:\d/)
        expectNothingReached()
      })
    )
  })
})

describe('any request to the endpoint', () => {
  const text = fc.string({ unit: 'binary', maxLength: 100 })
  const body = fc.oneof(
    fc
      .record(
        {
          query: fc.oneof(text, fc.constantFrom('mutation { refresh { status } }', '{ __typename }')),
          variables: fc.jsonValue()
        },
        { requiredKeys: [] }
      )
      .map((value) => JSON.stringify(value)),
    fc.json(),
    text
  )
  const method = fc.constantFrom('POST', 'POST', 'POST', 'GET', 'PUT', 'DELETE', 'PATCH', 'OPTIONS')
  const contentType = fc.constantFrom('application/json', 'application/json; charset=nonsense', 'text/plain')

  it('is answered below 500 and sets no cookie', async () => {
    await fc.assert(
      fc.asyncProperty(method, contentType, body, headers, async (verb, type, sent, extra) => {
        const response = await fetch(url, {
          method: verb,
          headers: { ...extra, 'content-type': type },
          body: verb === 'GET' ? null : sent
        })

        expect(response.status).toBeLessThan(500)
        expect(response.headers.getSetCookie()).toEqual([])
        expectNothingReached()
      }),
      { numRuns: 200 }
    )
  })
})
