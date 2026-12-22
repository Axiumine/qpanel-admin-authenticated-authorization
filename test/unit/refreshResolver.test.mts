import { ADMIN_ID } from '@axiumine/qpanel-common/db/schema'
import { RateLimitError, RefreshRefusedError } from '@axiumine/qpanel-common/session/errors'
import { KEYGRIP_ALGORITHM } from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import { graphql, GraphQLError, printSchema } from 'graphql'
import Keygrip from 'keygrip'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const lifecycle = vi.hoisted(() => ({ resolveRefreshSession: vi.fn(), rotateSession: vi.fn() }))

vi.mock('@axiumine/qpanel-common/session/lifecycle', () => lifecycle)

import type { ReadClaims } from '../../src/auth/adminClaims.mts'
import type { ResolverContext } from '../../src/graphql/context.mts'
import { createRefreshResolver, type RefreshDeps } from '../../src/graphql/mutations/refresh.mts'
import { createSchema } from '../../src/graphql/schema.mts'
import { TEST_SIGNER } from '../support/sessionKeys.mts'

const KEY = 'unit-test-only-signing-material-not-a-secret'
const TOKEN = '27119032-9043-4a9f-bd4c-9d06fd576290'
const ACCESS = '5b0c2b7e-3f0c-4a64-8f51-0d6f2b9a7c11'
const FAMILY = '0b4f7b2e-8f55-4c1e-9d3a-6a1d2c7e9b10'
const keygrip = new Keygrip([KEY], KEYGRIP_ALGORITHM)
const cookie = `refresh_token=${TOKEN}; refresh_token.sig=${keygrip.sign(`refresh_token=${TOKEN}`)}`

const SESSION = {
  adminId: ADMIN_ID,
  familyId: FAMILY,
  originalLogin: '1',
  sessionCapDays: '1',
  accessKey: 'k',
  refreshToken: `refresh:${TOKEN}`,
  claims: { email: 'admin@example.test' }
}

interface Fixture {
  deps: RefreshDeps
  http: ResolverContext['http']
  cookieSets: unknown[][]
  rows: unknown[]
  report: ReturnType<typeof vi.fn>
}

function fixture(headers: { cookie?: string; authorization?: string; 'user-agent'?: string } = { cookie }): Fixture {
  const cookieSets: unknown[][] = []
  const rows: unknown[] = []
  const report = vi.fn()
  const readClaims: ReadClaims = () => Promise.resolve({ email: 'admin@example.test' })
  const deps: RefreshDeps = {
    redis: { marker: 'redis' } as never,
    keys: createKeyspace('qpanel_dev:test:unit:', TEST_SIGNER),
    keygrip,
    readClaims,
    db: {
      insertInto: () => ({
        values: (row: unknown) => ({
          execute: () => {
            rows.push(row)

            return Promise.resolve()
          }
        })
      })
    } as never,
    report
  }
  const http: ResolverContext['http'] = {
    ip: '203.0.113.7',
    request: { header: headers },
    cookies: {
      get: () => undefined,
      set: (...args: unknown[]) => {
        cookieSets.push(args)
      }
    } as never
  }

  return { deps, http, cookieSets, rows, report }
}

const run = (f: Fixture) => createRefreshResolver(f.deps)(undefined, undefined, { http: f.http })

beforeEach(() => {
  lifecycle.resolveRefreshSession.mockReset()
  lifecycle.rotateSession.mockReset()
})

describe('the refresh resolver, success', () => {
  it('verifies the cookie, resolves the session, rotates it, sets the new cookie and answers the new access token', async () => {
    const f = fixture({ cookie, authorization: `Bearer access:${ACCESS}`, 'user-agent': 'UA' })
    const order: string[] = []

    lifecycle.resolveRefreshSession.mockImplementation(() => {
      order.push('resolve')

      return Promise.resolve(SESSION)
    })
    lifecycle.rotateSession.mockImplementation(() => {
      order.push('rotate')

      return Promise.resolve({ accessToken: 'new-access', refreshToken: 'new-refresh' })
    })
    f.http.cookies.set = ((...args: unknown[]) => {
      order.push('cookie')
      f.cookieSets.push(args)
    }) as never

    await expect(run(f)).resolves.toEqual({ status: true, accessToken: 'new-access' })

    expect(order).toEqual(['resolve', 'rotate', 'cookie'])
    expect(lifecycle.resolveRefreshSession).toHaveBeenCalledTimes(1)
    expect(lifecycle.resolveRefreshSession).toHaveBeenCalledWith(f.deps.redis, f.deps.keys, {
      refreshToken: `refresh:${TOKEN}`,
      readClaims: f.deps.readClaims
    })
    expect(lifecycle.rotateSession).toHaveBeenCalledTimes(1)
    expect(lifecycle.rotateSession).toHaveBeenCalledWith(f.deps.redis, f.deps.keys, {
      session: SESSION,
      presentedAccessToken: `access:${ACCESS}`
    })
  })

  it('sets the refresh cookie httpOnly, SameSite=Strict, not Secure (nginx adds it), for what is left of the cap', async () => {
    const f = fixture()
    const now = Date.UTC(2026, 0, 31)

    vi.useFakeTimers({ toFake: ['Date'], now })
    lifecycle.resolveRefreshSession.mockResolvedValue({
      ...SESSION,
      originalLogin: String(now - 60 * 60 * 1000),
      sessionCapDays: '30'
    })
    lifecycle.rotateSession.mockResolvedValue({ accessToken: 'new-access', refreshToken: 'new-refresh' })

    await run(f)
    vi.useRealTimers()

    expect(f.cookieSets).toHaveLength(1)
    expect(f.cookieSets[0]?.slice(0, 2)).toEqual(['refresh_token', 'new-refresh'])
    expect(f.cookieSets[0]?.[2]).toMatchObject({
      httpOnly: true,
      sameSite: 'Strict',
      secure: false,
      maxAge: (30 * 24 - 1) * 60 * 60 * 1000
    })
    expect(f.cookieSets[0]?.[2]).not.toHaveProperty('path')
  })

  it('passes no presented access token when the call carries none, which is the ordinary page reload', async () => {
    const f = fixture({ cookie })

    lifecycle.resolveRefreshSession.mockResolvedValue(SESSION)
    lifecycle.rotateSession.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' })

    await run(f)

    expect(lifecycle.rotateSession.mock.calls[0]?.[2]).toStrictEqual({ session: SESSION, presentedAccessToken: undefined })
  })

  it('ignores an Authorization header that is not exactly Bearer access:<uuid>', async () => {
    const f = fixture({ cookie, authorization: `Bearer refresh:${ACCESS}` })

    lifecycle.resolveRefreshSession.mockResolvedValue(SESSION)
    lifecycle.rotateSession.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' })

    await run(f)

    expect(lifecycle.rotateSession.mock.calls[0]?.[2]).toStrictEqual({ session: SESSION, presentedAccessToken: undefined })
  })

  it('never puts the new refresh token in the answer', async () => {
    const f = fixture()

    lifecycle.resolveRefreshSession.mockResolvedValue(SESSION)
    lifecycle.rotateSession.mockResolvedValue({ accessToken: 'new-access', refreshToken: 'new-refresh-secret' })

    expect(JSON.stringify(await run(f))).not.toContain('new-refresh-secret')
  })
})

describe('the refresh resolver, failure', () => {
  const failedWith = async (f: Fixture): Promise<GraphQLError> => {
    const caught: unknown = await run(f).then(
      () => undefined,
      (reason: unknown) => reason
    )

    expect(caught).toBeInstanceOf(GraphQLError)

    return caught as GraphQLError
  }
  const status = (error: GraphQLError) => (error.extensions['http'] as { status: number }).status

  it('answers 412 and calls nothing when the request has no cookie at all', async () => {
    const f = fixture({})
    const error = await failedWith(f)

    expect(status(error)).toBe(412)
    expect(lifecycle.resolveRefreshSession).not.toHaveBeenCalled()
    expect(lifecycle.rotateSession).not.toHaveBeenCalled()
    expect(f.cookieSets).toEqual([])
  })

  it('answers 401 and calls nothing when the signature is not one of the keys', async () => {
    const f = fixture({ cookie: cookie.replace(/refresh_token\.sig=.*/, 'refresh_token.sig=forged') })

    expect(status(await failedWith(f))).toBe(401)
    expect(lifecycle.resolveRefreshSession).not.toHaveBeenCalled()
    expect(f.cookieSets).toEqual([])
  })

  it('rotates nothing and sets no cookie when the session cannot be resolved, and answers 498', async () => {
    const f = fixture()

    lifecycle.resolveRefreshSession.mockRejectedValue(new RefreshRefusedError('missing'))

    expect(status(await failedWith(f))).toBe(498)
    expect(lifecycle.rotateSession).not.toHaveBeenCalled()
    expect(f.cookieSets).toEqual([])
  })

  it('answers 498, with no cookie, when the session is revoked between the lookup and the rotation', async () => {
    const f = fixture()

    lifecycle.resolveRefreshSession.mockResolvedValue(SESSION)
    lifecycle.rotateSession.mockRejectedValue(new RefreshRefusedError('missing'))

    expect(status(await failedWith(f))).toBe(498)
    expect(f.cookieSets).toEqual([])
    expect(f.rows).toEqual([])
    expect(f.report).not.toHaveBeenCalled()
  })

  it('sets no cookie when the rotation fails, and answers 429 for a rate limit', async () => {
    const f = fixture()

    lifecycle.resolveRefreshSession.mockResolvedValue(SESSION)
    lifecycle.rotateSession.mockRejectedValue(new RateLimitError())

    expect(status(await failedWith(f))).toBe(429)
    expect(f.cookieSets).toEqual([])
  })

  it('audits a replay with the address and the user agent of the request that presented the old token', async () => {
    const f = fixture({ cookie, 'user-agent': 'Mozilla/5.0 (replayer)' })

    lifecycle.resolveRefreshSession.mockRejectedValue(new RefreshRefusedError('replayed', FAMILY, ADMIN_ID, true))

    expect(status(await failedWith(f))).toBe(498)
    expect(f.rows).toEqual([
      {
        action: 'refresh_reuse_detected',
        entityType: 'session_family',
        entityId: FAMILY,
        ip: '203.0.113.7',
        userAgent: 'Mozilla/5.0 (replayer)',
        detail: '{"adminId":"1"}'
      }
    ])
    // the audit row names the family and the account: not the token that was replayed, whole or hashed
    expect(JSON.stringify(f.rows)).not.toContain(TOKEN)
  })

  // S-12: the first replay of a consumed token revokes the lineage; the ones after it find nothing left to remove.
  it('writes no audit row for a replay that revoked nothing, and answers the same 498', async () => {
    const first = fixture({ cookie })
    const again = fixture({ cookie })

    lifecycle.resolveRefreshSession.mockRejectedValueOnce(new RefreshRefusedError('replayed', FAMILY, ADMIN_ID, true))
    lifecycle.resolveRefreshSession.mockRejectedValueOnce(new RefreshRefusedError('replayed', FAMILY, ADMIN_ID, false))

    const answered = await failedWith(first)
    const repeated = await failedWith(again)

    expect(status(repeated)).toBe(498)
    expect(repeated.toJSON()).toEqual(answered.toJSON())
    expect(first.rows).toHaveLength(1)
    expect(again.rows).toEqual([])
    expect(again.report).not.toHaveBeenCalled()
  })

  it('reports an unexpected failure and answers a generic 500', async () => {
    const f = fixture()
    const failure = new Error('socket hang up')

    lifecycle.resolveRefreshSession.mockRejectedValue(failure)

    expect(status(await failedWith(f))).toBe(500)
    expect(f.report).toHaveBeenCalledWith(failure, 'refresh failed')
  })
})

describe('the schema', () => {
  it('is one mutation and one query, and nothing else', () => {
    const f = fixture()

    expect(printSchema(createSchema(f.deps))).toBe(`schema {
  query: QueriesApi
  mutation: MutationsApi
}

type QueriesApi {
  """Answers pong. Needs no cookie."""
  ping: String!
}

type MutationsApi {
  """Rotates the refresh cookie and answers a new access token."""
  refresh: RefreshType!
}

type RefreshType {
  status: Boolean!
  accessToken: String!
}`)
  })

  it('answers pong to ping and the resolver result to refresh, through graphql-js', async () => {
    const f = fixture()
    const schema = createSchema(f.deps)

    lifecycle.resolveRefreshSession.mockResolvedValue(SESSION)
    lifecycle.rotateSession.mockResolvedValue({ accessToken: 'new-access', refreshToken: 'new-refresh' })

    expect(await graphql({ schema, source: '{ ping }', contextValue: { http: f.http } })).toEqual({ data: { ping: 'pong' } })
    expect(
      await graphql({ schema, source: 'mutation { refresh { status accessToken } }', contextValue: { http: f.http } })
    ).toEqual({
      data: { refresh: { status: true, accessToken: 'new-access' } }
    })
  })
})
