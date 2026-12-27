// Property-based tests of the two credentials a request carries, the signed cookie and the `Authorization` header. Left out
// of the mutation run on purpose (vitest.mutation.config.mts).
import * as fc from 'fast-check'
import { GraphQLError } from 'graphql'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { readPresentedAccessToken, readRefreshToken } from '../../src/auth/credentials.mts'
import { cookieHeader, keygrip, OTHER_TOKEN, SIGNATURES, TOKEN } from './cookies.ts'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('readPresentedAccessToken, for any Authorization header', () => {
  const header = fc.oneof(
    fc
      .tuple(
        fc.constantFrom('', ' ', 'x'),
        fc.constantFrom('Bearer ', 'bearer ', 'Bearer  ', 'Basic ', ''),
        fc.constantFrom('access:', 'refresh:', 'Access:', ''),
        fc.oneof(
          fc.uuid(),
          fc.uuid().map((uuid) => uuid.toUpperCase()),
          fc.string({ maxLength: 40 })
        ),
        fc.constantFrom('', '', ' ', '\n', ', Bearer access:x', '0')
      )
      .map((parts) => parts.join('')),
    fc.string({ unit: 'binary' }),
    fc.constant(undefined)
  )

  // What is answered is hashed into a Redis key that the rotation deletes.
  it('answers nothing, or exactly the access token that follows `Bearer `', async () => {
    await fc.assert(
      fc.property(header, (authorization) => {
        const token = readPresentedAccessToken(authorization)

        if (token === undefined) return
        expect(authorization).toBe(`Bearer ${token}`)
        expect(token).toMatch(/^access:[0-9a-f-]{36}$/)
      }),
      { numRuns: 500 }
    )
  })
})

describe('readRefreshToken, for any Cookie header', () => {
  const request = fc.option(cookieHeader, { nil: undefined, freq: 10 })
  const mode = fc.constantFrom('', 'migrate', 'true')

  it('answers only the token the key signed, or a 401, 412 or 499 that quotes nothing of the cookie', async () => {
    await fc.assert(
      fc.property(request, mode, (cookie, prefix) => {
        vi.stubEnv('REFRESH_COOKIE_HOST_PREFIX', prefix)
        let token: string
        try {
          token = readRefreshToken({ request: { header: { cookie } } }, keygrip)
        } catch (error) {
          expect(error).toBeInstanceOf(GraphQLError)
          expect([401, 412, 499]).toContain(((error as GraphQLError).extensions['http'] as { status: number }).status)
          const answer = JSON.stringify((error as GraphQLError).toJSON())
          for (const secret of [TOKEN, OTHER_TOKEN, ...SIGNATURES]) expect(answer).not.toContain(secret)
          return
        }

        expect(token).toBe(`refresh:${TOKEN}`)
        expect(SIGNATURES.some((signature) => cookie?.includes(signature))).toBe(true)
      }),
      { numRuns: 500 }
    )
  })
})
