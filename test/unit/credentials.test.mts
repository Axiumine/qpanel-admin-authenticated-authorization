import { KEYGRIP_ALGORITHM } from '@thedoctorweb_agency/qpanel-common/session/keygrip'
import { GraphQLError } from 'graphql'
import Keygrip from 'keygrip'
import { describe, expect, it } from 'vitest'

import { readPresentedAccessToken, readRefreshToken } from '../../src/auth/credentials.mts'

// Two made-up key sets, 64 bytes each in the real thing and arbitrary here: Keygrip only needs a string.
const KEY_NEW = 'test-signing-key-new-0000000000000000000000000000000000000000000000'
const KEY_OLD = 'test-signing-key-old-0000000000000000000000000000000000000000000000'
const TOKEN = '27119032-9043-4a9f-bd4c-9d06fd576290'
const ACCESS = '5b0c2b7e-3f0c-4a64-8f51-0d6f2b9a7c11'

const signed = (keys: Keygrip, token = TOKEN) =>
  `refresh_token=${token}; refresh_token.sig=${keys.sign(`refresh_token=${token}`)}`
const ctx = (cookie: string | undefined) => ({ request: { header: cookie === undefined ? {} : { cookie } } })

/** The HTTP status a thrown cookie problem carries, or fails the test when the error is not the shared GraphQLError. */
function statusOf(action: () => unknown): number | undefined {
  try {
    action()
  } catch (error) {
    expect(error).toBeInstanceOf(GraphQLError)

    return (error as GraphQLError).extensions['http'] === undefined
      ? undefined
      : ((error as GraphQLError).extensions['http'] as { status: number }).status
  }

  throw new Error('nothing was thrown')
}

describe('readRefreshToken', () => {
  it('answers the prefixed token of a cookie pair signed by the current key', () => {
    const keys = new Keygrip([KEY_NEW], KEYGRIP_ALGORITHM)

    expect(readRefreshToken(ctx(signed(keys)), keys)).toBe(`refresh:${TOKEN}`)
  })

  it('still accepts a cookie signed by an older key of the set', () => {
    const before = new Keygrip([KEY_OLD], KEYGRIP_ALGORITHM)
    const after = new Keygrip([KEY_NEW, KEY_OLD], KEYGRIP_ALGORITHM)

    expect(readRefreshToken(ctx(signed(before)), after)).toBe(`refresh:${TOKEN}`)
  })

  it('answers 412 for a request with no Cookie header', () => {
    expect(statusOf(() => readRefreshToken(ctx(undefined), new Keygrip([KEY_NEW], KEYGRIP_ALGORITHM)))).toBe(412)
  })

  it('answers 499 for a request whose cookies are not the refresh pair', () => {
    expect(statusOf(() => readRefreshToken(ctx('other=1'), new Keygrip([KEY_NEW], KEYGRIP_ALGORITHM)))).toBe(499)
  })

  it('answers 499 for a token with no signature', () => {
    expect(statusOf(() => readRefreshToken(ctx(`refresh_token=${TOKEN}`), new Keygrip([KEY_NEW], KEYGRIP_ALGORITHM)))).toBe(499)
  })

  it('answers 401 for a signature no key of the set made', () => {
    const keys = new Keygrip([KEY_NEW], KEYGRIP_ALGORITHM)
    const stranger = new Keygrip([KEY_OLD], KEYGRIP_ALGORITHM)

    expect(statusOf(() => readRefreshToken(ctx(signed(stranger)), keys))).toBe(401)
  })

  it('answers 401 for a token that was changed after it was signed', () => {
    const keys = new Keygrip([KEY_NEW], KEYGRIP_ALGORITHM)
    const cookie = signed(keys).replace(TOKEN, '00000000-0000-4000-8000-000000000000')

    expect(statusOf(() => readRefreshToken(ctx(cookie), keys))).toBe(401)
  })
})

describe('readPresentedAccessToken', () => {
  it('answers access:<uuid> for exactly Bearer access:<uuid>', () => {
    expect(readPresentedAccessToken(`Bearer access:${ACCESS}`)).toBe(`access:${ACCESS}`)
  })

  it('answers undefined for a missing header', () => {
    expect(readPresentedAccessToken(undefined)).toBeUndefined()
    expect(readPresentedAccessToken('')).toBeUndefined()
  })

  it.each([
    ['a refresh token, which would retire somebody refresh session', `Bearer refresh:${ACCESS}`],
    ['no prefix', `Bearer ${ACCESS}`],
    ['another scheme', `Basic access:${ACCESS}`],
    ['a lowercase scheme', `bearer access:${ACCESS}`],
    ['a trailing character', `Bearer access:${ACCESS}x`],
    ['a leading space', ` Bearer access:${ACCESS}`],
    ['a trailing space', `Bearer access:${ACCESS} `],
    ['a second token', `Bearer access:${ACCESS} access:${ACCESS}`],
    ['an upper-case uuid', `Bearer access:${ACCESS.toUpperCase()}`],
    ['a uuid cut short', `Bearer access:${ACCESS.slice(0, -1)}`],
    ['a line break after it', `Bearer access:${ACCESS}\n`],
    ['a prefix in front of the scheme', `x Bearer access:${ACCESS}`]
  ])('answers undefined for %s', (_label, header) => {
    expect(readPresentedAccessToken(header)).toBeUndefined()
  })
})
