import { afterEach, describe, expect, it, vi } from 'vitest'

import { setRefreshCookie } from '../../src/auth/refreshCookie.mts'

const MAX_AGE = 1234

function fakeCookies(present?: string) {
  return { get: vi.fn(() => present), set: vi.fn() }
}

describe('setRefreshCookie', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('sets the cookie with the age it is given', () => {
    vi.stubEnv('REFRESH_COOKIE_HOST_PREFIX', '')
    const cookies = fakeCookies()

    setRefreshCookie({ cookies }, 'token-value', MAX_AGE)

    expect(cookies.set.mock.calls).toEqual([
      ['refresh_token', 'token-value', { httpOnly: true, sameSite: 'Strict', secure: false, maxAge: MAX_AGE }]
    ])
  })

  it('gives no age to the cookie it expires under the __Host- prefix', () => {
    vi.stubEnv('REFRESH_COOKIE_HOST_PREFIX', 'true')
    const cookies = fakeCookies()

    setRefreshCookie({ cookies }, 'token-value', MAX_AGE)

    expect(cookies.set.mock.calls).toEqual([
      ['__Host-refresh_token', 'token-value', expect.objectContaining({ maxAge: MAX_AGE })],
      ['refresh_token', '', { httpOnly: true, sameSite: 'Strict', secure: false }]
    ])
  })

  it('hands koa-utils the request, which decides what happens to the old pair while migrating', () => {
    vi.stubEnv('REFRESH_COOKIE_HOST_PREFIX', 'migrate')
    const cookies = fakeCookies()

    setRefreshCookie(
      { cookies, request: { header: { cookie: '__Host-refresh_token=a; __Host-refresh_token.sig=b' } } },
      'token-value',
      MAX_AGE
    )

    expect(cookies.set.mock.calls.map(([name, value]) => [name, value])).toEqual([
      ['__Host-refresh_token', 'token-value'],
      ['refresh_token', '']
    ])
  })
})
