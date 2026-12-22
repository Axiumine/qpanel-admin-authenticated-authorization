import { ADMIN_ID } from '@axiumine/qpanel-common/db/schema'
import { hashSessionToken } from '@axiumine/qpanel-common/session/digest'
import { RATE_LIMITS } from '@axiumine/qpanel-common/session/rateLimit'
import { logoutSession } from '@axiumine/qpanel-common/session/revoke'
import { readAccessSession, type SessionStore } from '@axiumine/qpanel-common/session/sessionData'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { OTHER_SIGNER, seedSealed, TEST_VERIFIER, unsealed } from '../support/sessionKeys.mts'
import { ADMIN_EMAIL, type Answer, openWorld, refreshTokenOf, type World } from '../support/world.mts'

/**
 * The refresh service over the real thing: the session helpers of qpanel-common on a real 3-master Redis cluster (as `qpanel_dev`,
 * under `qpanel_dev:test:<run id>:`), the audit write on the real test database (as `qpanel_test_app`), and a server on a free
 * port. Sessions are created the way login creates them (`createSession`) and never through the login service. The `admin` row is
 * never written: the claims are read by a stand-in here, and the real SQL of the read is proved in `adminClaims.test.mts`.
 *
 * Every session hash carries an Ed25519 signature (S-01, ADR-053): the world's keyspace holds the signer `createSession` and the rotation
 * write with, and a stored hash is read back through `unsealed`, never as the raw hash.
 */
let world: World
let url: string

beforeAll(async () => {
  world = await openWorld()
  url = (await world.serve()).url
})

afterAll(async () => {
  await world.close()
})

const accessOf = (accessToken: string) => readAccessSession(world.run.cluster as never, world.keys, `access:${accessToken}`)
const store = () => world.run.cluster as unknown as SessionStore

/** The audit rows of one session family, read back through the app role (which can SELECT but not UPDATE or DELETE). */
const auditRows = (familyId: string) => world.db.selectFrom('auditEvent').selectAll().where('entityId', '=', familyId).execute()

/** The family id of a refresh session, read from its hash (opened: a hash that is not signed has none). */
async function familyOf(refreshToken: string): Promise<string> {
  const hash = await unsealed(store(), world.keys.session(`refresh:${refreshToken}`))

  return hash?.['familyId'] ?? ''
}

/** Moves the tombstone of a consumed token past the 10 s window, by its age and not by the clock. */
const ageTombstone = (refreshToken: string) =>
  world.run.cluster.hSet(world.keys.tombstone(`refresh:${refreshToken}`), { consumedAt: String(Date.now() - 60_000) })

/** Fails when what was written to the audit table names a token, or the digest that names its session in Redis. */
function expectNoCredential(rows: unknown, tokens: string[]): void {
  const written = JSON.stringify(rows)

  for (const token of tokens) {
    expect(written).not.toContain(token)
    expect(written).not.toContain(hashSessionToken(`refresh:${token}`))
    expect(written).not.toContain(hashSessionToken(`access:${token}`))
  }
}

describe('a refresh, end to end', () => {
  it('rotates the pair: a new access token in the body, a new signed cookie, and the old pair retired', async () => {
    const login = await world.login()
    const family = await familyOf(login.refreshToken)
    const answer = await world.refresh(url, { cookie: login.cookie, authorization: `Bearer access:${login.accessToken}` })

    expect(answer.status).toBe(200)

    const { accessToken, status } = (answer.body['data'] as { refresh: { status: boolean; accessToken: string } }).refresh
    const next = world.cookieFrom(answer)

    expect(status).toBe(true)
    expect(accessToken).toMatch(/^[0-9a-f-]{36}$/)
    expect(accessToken).not.toBe(login.accessToken)
    expect(refreshTokenOf(next)).not.toBe(login.refreshToken)
    expect(JSON.stringify(answer.body)).not.toContain(refreshTokenOf(next))

    // the new access token is a live session with the claims read from the account, and the family of the login it came from
    expect(family).not.toBe('')
    expect(await accessOf(accessToken)).toEqual({ adminId: ADMIN_ID, familyId: family, email: ADMIN_EMAIL })
    // the old pair is gone, the access half through the header the call carried
    expect(await accessOf(login.accessToken)).toBeUndefined()
    expect(await world.run.cluster.exists(world.keys.session(`refresh:${login.refreshToken}`))).toBe(0)
    expect(await world.run.cluster.exists(world.keys.session(`refresh:${refreshTokenOf(next)}`))).toBe(1)
  })

  it('retires the old access token too when the call carries no Authorization header, which is the page reload', async () => {
    const login = await world.login()
    const answer = await world.refresh(url, { cookie: login.cookie })

    expect(answer.status).toBe(200)
    expect(await accessOf(login.accessToken)).toBeUndefined()
  })

  it('carries the lineage through the rotation and never extends the cap', async () => {
    const login = await world.login(ADMIN_ID, true)
    const before = await unsealed(store(), world.keys.session(`refresh:${login.refreshToken}`))
    const answer = await world.refresh(url, { cookie: login.cookie })
    const after = await unsealed(store(), world.keys.session(`refresh:${refreshTokenOf(world.cookieFrom(answer))}`))

    expect(before?.['familyId']).toMatch(/^[0-9a-f-]{36}$/)
    expect(after?.['familyId']).toBe(before?.['familyId'])
    expect(after?.['originalLogin']).toBe(before?.['originalLogin'])
    expect(after?.['sessionCapDays']).toBe('30')
    expect(after?.['adminId']).toBe(ADMIN_ID)

    // the key lives for what is left of the cap, measured from the first login, and not for a fresh 30 days
    const ttl = await world.run.cluster.ttl(world.keys.session(`refresh:${refreshTokenOf(world.cookieFrom(answer))}`))
    const left = (Number(before?.['originalLogin']) + 30 * 24 * 60 * 60 * 1000 - Date.now()) / 1000

    expect(ttl).toBeLessThanOrEqual(Math.ceil(left))
    expect(ttl).toBeGreaterThan(left - 60)

    // the browser is told the same: both halves of the cookie pair expire with the session
    for (const line of answer.setCookie) {
      const kept = (Date.parse(/expires=([^;]+)/i.exec(line)?.[1] ?? '') - Date.now()) / 1000

      expect(Math.abs(kept - left)).toBeLessThan(60)
    }
    expect(answer.setCookie).toHaveLength(2)
  })

  it('gives the default session a one-day cap and keeps it', async () => {
    const login = await world.login(ADMIN_ID, false)
    const answer = await world.refresh(url, { cookie: login.cookie })
    const ttl = await world.run.cluster.ttl(world.keys.session(`refresh:${refreshTokenOf(world.cookieFrom(answer))}`))

    expect(ttl).toBeGreaterThan(24 * 60 * 60 - 120)
    expect(ttl).toBeLessThanOrEqual(24 * 60 * 60)
  })

  it('leaves no key without a TTL, whatever the rotation wrote (the Keygrip record is the one key that has none)', async () => {
    const login = await world.login()

    await world.refresh(url, { cookie: login.cookie })

    const withoutTtl: string[] = []

    for (const key of world.run.touched()) {
      if (key !== world.keys.keygrip() && (await world.run.cluster.ttl(key)) === -1)
        withoutTtl.push(key.replace(world.run.prefix, ''))
    }

    expect(withoutTtl).toEqual([])
  })

  it('chains: the cookie each refresh sets is the one the next refresh needs', async () => {
    let cookie = (await world.login()).cookie

    for (let round = 0; round < 3; round += 1) {
      const answer = await world.refresh(url, { cookie })

      expect(answer.status).toBe(200)
      cookie = world.cookieFrom(answer)
    }
  })
})

describe('a request the signature or the cookie refuses', () => {
  it('answers 412 for a request with no cookie header and creates nothing', async () => {
    const before = world.run.touched().length
    const answer = await world.refresh(url)

    expect(answer.status).toBe(412)
    expect(answer.setCookie).toEqual([])
    expect(world.run.touched().length).toBe(before)
  })

  it('answers 401 for a signature made with other keys, and does not consume the session', async () => {
    const login = await world.login()
    const forged = `refresh_token=${login.refreshToken}; refresh_token.sig=${'A'.repeat(86)}`

    expect((await world.refresh(url, { cookie: forged })).status).toBe(401)
    expect((await world.refresh(url, { cookie: login.cookie })).status).toBe(200)
  })

  it('answers 401 for a genuine signature on a different token', async () => {
    const mine = await world.login()
    const other = await world.login()
    const swapped = `refresh_token=${other.refreshToken}; ${/refresh_token\.sig=.*/.exec(mine.cookie)?.[0] ?? ''}`

    expect((await world.refresh(url, { cookie: swapped })).status).toBe(401)
  })

  it('answers 498 for a signed token that no session backs, the same answer an expired session gets', async () => {
    const answer = await world.refresh(url, { cookie: world.signedCookie('00000000-0000-4000-8000-000000000000') })

    expect(answer.status).toBe(498)
    expect(answer.setCookie).toEqual([])
  })
})

describe('the signature on a session', () => {
  const UNKNOWN = '00000000-0000-4000-8000-000000000002'

  it('signs both hashes of the pair a rotation writes, each for its own key and for the test key only', async () => {
    const login = await world.login()
    const answer = await world.refresh(url, { cookie: login.cookie })
    const { accessToken } = (answer.body['data'] as { refresh: { accessToken: string } }).refresh
    const written = [
      world.keys.session(`refresh:${refreshTokenOf(world.cookieFrom(answer))}`),
      world.keys.session(`access:${accessToken}`)
    ]
    const signatures: string[] = []

    for (const key of written) {
      const stored = await world.run.cluster.hGetAll(key)
      const { sig, ...fields } = stored

      expect(sig).toMatch(/^[0-9a-f]{128}$/)
      expect(fields['adminId']).toBe(ADMIN_ID)
      // opened with the public key it is the hash without its signature; with another key it is nothing
      expect(TEST_VERIFIER.open(key, stored)).toEqual(fields)
      expect(OTHER_SIGNER.open(key, stored)).toEqual({})
      signatures.push(sig ?? '')
    }

    expect(new Set(signatures).size).toBe(2)
  })

  // Each row is a way to make a session that was not written by the service holding the key. A refusal is the one of an unknown token:
  // 498, byte for byte, and nothing is consumed or revoked.
  const forgeries: [string, (key: string, fields: Record<string, string>) => Promise<unknown>][] = [
    ['has no signature', (key) => world.run.cluster.hDel(key, 'sig')],
    ['has a signature that is not one', (key) => world.run.cluster.hSet(key, { sig: '0'.repeat(128) })],
    ['is signed with another key', (key, fields) => seedSealed(store(), key, fields, OTHER_SIGNER)],
    ['has a field changed after it was signed', (key) => world.run.cluster.hSet(key, { sessionCapDays: '3650' })],
    ['has a field added after it was signed', (key) => world.run.cluster.hSet(key, { note: 'added' })]
  ]

  it.each(forgeries)('refuses a refresh session that %s, as it refuses an unknown token', async (_label, forge) => {
    const login = await world.login()
    const refreshKey = world.keys.session(`refresh:${login.refreshToken}`)
    const fields = (await unsealed(store(), refreshKey)) ?? {}

    expect(fields['adminId']).toBe(ADMIN_ID)
    await forge(refreshKey, fields)
    world.report.mockClear()

    const answer = await world.refresh(url, { cookie: login.cookie })
    const unknown = await world.refresh(url, { cookie: world.signedCookie(UNKNOWN) })

    expect(answer.status).toBe(498)
    expect(JSON.stringify(answer.body)).toBe(JSON.stringify(unknown.body))
    expect(answer.setCookie).toEqual([])
    // nothing was rotated, consumed or revoked, and nothing was reported
    expect(await world.run.cluster.exists(refreshKey)).toBe(1)
    expect(await world.run.cluster.exists(world.keys.tombstone(`refresh:${login.refreshToken}`))).toBe(0)
    expect(await accessOf(login.accessToken)).toBeDefined()
    expect(world.report).not.toHaveBeenCalled()
  })

  it('accepts the same session again once it is signed with the right key', async () => {
    const login = await world.login()
    const refreshKey = world.keys.session(`refresh:${login.refreshToken}`)
    const fields = (await unsealed(store(), refreshKey)) ?? {}

    await seedSealed(store(), refreshKey, fields, OTHER_SIGNER)
    expect((await world.refresh(url, { cookie: login.cookie })).status).toBe(498)

    await seedSealed(store(), refreshKey, fields)
    expect((await world.refresh(url, { cookie: login.cookie })).status).toBe(200)
  })

  it('refuses a signed hash copied under the key of a token its writer never made, whole and with its signature', async () => {
    const login = await world.login()
    const stored = await world.run.cluster.hGetAll(world.keys.session(`refresh:${login.refreshToken}`))
    const copy = world.keys.session(`refresh:${UNKNOWN}`)

    await world.run.cluster.hSet(copy, stored)
    await world.run.cluster.expire(copy, 60)

    const answer = await world.refresh(url, { cookie: world.signedCookie(UNKNOWN) })
    const unknown = await world.refresh(url, { cookie: world.signedCookie('00000000-0000-4000-8000-000000000003') })

    expect(answer.status).toBe(498)
    expect(JSON.stringify(answer.body)).toBe(JSON.stringify(unknown.body))
    expect(answer.setCookie).toEqual([])
    // the original is untouched and still works
    expect((await world.refresh(url, { cookie: login.cookie })).status).toBe(200)
  })
})

describe('a token presented twice', () => {
  it('tells the loser of a multi-tab race to retry, and touches neither the family nor the audit log', async () => {
    const login = await world.login()
    const winner = await world.refresh(url, { cookie: login.cookie })
    const loser = await world.refresh(url, { cookie: login.cookie })
    const familyId = await familyOf(refreshTokenOf(world.cookieFrom(winner)))

    expect(winner.status).toBe(200)
    expect(loser.status).toBe(409)
    expect(JSON.stringify(loser.body)).toContain('REFRESH_RACE_RETRY')
    expect(loser.setCookie).toEqual([])
    expect(await auditRows(familyId)).toEqual([])
    // the winner's session is alive: the retry with the cookie the winner set works
    expect((await world.refresh(url, { cookie: world.cookieFrom(winner) })).status).toBe(200)
  })

  it('lets exactly one of two simultaneous requests rotate', async () => {
    const login = await world.login()
    const answers = await Promise.all([
      world.refresh(url, { cookie: login.cookie }),
      world.refresh(url, { cookie: login.cookie })
    ])

    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409])
    expect(answers.filter((answer) => answer.setCookie.length > 0)).toHaveLength(1)
  })

  it('kills the whole family and audits it when an old token comes back after the grace window', async () => {
    const login = await world.login()
    const first = await world.refresh(url, { cookie: login.cookie })
    const liveCookie = world.cookieFrom(first)
    const familyId = await familyOf(refreshTokenOf(liveCookie))
    const liveAccess = (first.body['data'] as { refresh: { accessToken: string } }).refresh.accessToken

    // Past the 10 s window, by moving the tombstone's age and not the clock.
    await world.run.cluster.hSet(world.keys.tombstone(`refresh:${login.refreshToken}`), {
      consumedAt: String(Date.now() - 60_000)
    })

    const replay = await world.refresh(url, { cookie: login.cookie, 'user-agent': 'stolen-token-client/1.0' })

    expect(replay.status).toBe(498)
    expect(replay.setCookie).toEqual([])
    // the lineage is dead: the legitimate holder's live session went with it
    expect(await accessOf(liveAccess)).toBeUndefined()
    expect(await world.run.cluster.exists(world.keys.session(`refresh:${refreshTokenOf(liveCookie)}`))).toBe(0)
    expect((await world.refresh(url, { cookie: liveCookie })).status).toBe(498)

    // and one audit row says so, without a token or a digest in it
    const rows = await auditRows(familyId)

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      action: 'refresh_reuse_detected',
      entityType: 'session_family',
      entityId: familyId,
      userAgent: 'stolen-token-client/1.0',
      detail: { adminId: ADMIN_ID }
    })
    expect(rows[0]?.ip).toMatch(/(^|:)127\.0\.0\.1$/)
    expect(Math.abs((rows[0]?.occurredAt.getTime() ?? 0) - Date.now())).toBeLessThan(60_000)

    const written = JSON.stringify(rows)
    const secrets = [login.refreshToken, login.accessToken, refreshTokenOf(liveCookie), liveAccess]

    for (const secret of secrets) {
      expect(written).not.toContain(secret)
      expect(written).not.toContain(hashSessionToken(`refresh:${secret}`))
      expect(written).not.toContain(hashSessionToken(`access:${secret}`))
    }
  })

  // S-12: a consumed token can be replayed any number of times, and only the first replay finds a session left to remove. The table is
  // append-only for the app role, so one row per replay would be a row per request of whoever holds the token.
  it('audits the first replay of a token once, and the replays after it write no row and answer the same 498', async () => {
    const login = await world.login()
    const first = await world.refresh(url, { cookie: login.cookie })
    const liveCookie = world.cookieFrom(first)
    const familyId = await familyOf(refreshTokenOf(liveCookie))

    await ageTombstone(login.refreshToken)

    const replays: Answer[] = []

    for (let attempt = 0; attempt < 3; attempt += 1) replays.push(await world.refresh(url, { cookie: login.cookie }))

    expect(replays.map((replay) => replay.status)).toEqual([498, 498, 498])
    expect(new Set(replays.map((replay) => JSON.stringify(replay.body))).size).toBe(1)
    expect(replays.flatMap((replay) => replay.setCookie)).toEqual([])

    const rows = await auditRows(familyId)

    expect(rows).toHaveLength(1)
    expect(rows[0]?.detail).toEqual({ adminId: ADMIN_ID })
    expectNoCredential(rows, [login.refreshToken, login.accessToken, refreshTokenOf(liveCookie)])
  })

  it('audits a lineage once even when two of its consumed tokens are replayed', async () => {
    const login = await world.login()
    const first = await world.refresh(url, { cookie: login.cookie })
    const second = await world.refresh(url, { cookie: world.cookieFrom(first) })
    const liveCookie = world.cookieFrom(second)
    const familyId = await familyOf(refreshTokenOf(liveCookie))
    const middle = refreshTokenOf(world.cookieFrom(first))

    await ageTombstone(login.refreshToken)
    await ageTombstone(middle)

    const answers = [
      await world.refresh(url, { cookie: login.cookie }),
      await world.refresh(url, { cookie: world.cookieFrom(first) }),
      await world.refresh(url, { cookie: login.cookie })
    ]

    expect(answers.map((answer) => answer.status)).toEqual([498, 498, 498])
    // the first replay took the live session with it
    expect(await world.run.cluster.exists(world.keys.session(`refresh:${refreshTokenOf(liveCookie)}`))).toBe(0)

    const rows = await auditRows(familyId)

    expect(rows).toHaveLength(1)
    expectNoCredential(rows, [login.refreshToken, middle, refreshTokenOf(liveCookie)])
  })

  it('answers a reuse exactly as it answers an expired token, so a replayer learns nothing', async () => {
    const login = await world.login()

    await world.refresh(url, { cookie: login.cookie })
    await world.run.cluster.hSet(world.keys.tombstone(`refresh:${login.refreshToken}`), {
      consumedAt: String(Date.now() - 60_000)
    })

    const replay = await world.refresh(url, { cookie: login.cookie })
    const unknown = await world.refresh(url, { cookie: world.signedCookie('00000000-0000-4000-8000-000000000001') })

    expect(replay.status).toBe(498)
    expect(replay.body).toEqual(unknown.body)
  })
})

describe('a session ended while it is being refreshed', () => {
  it('answers 498, sets no cookie, leaves nothing of the new pair behind and writes no audit row', async () => {
    const login = await world.login()
    const family = await familyOf(login.refreshToken)
    const sessionKeys = () => world.run.touched().filter((key) => /^[0-9a-f]{64}$/.test(key.slice(world.run.prefix.length)))
    // The claims are read between the lookup of the session and its rotation: a logout lands exactly there.
    const server = await world.serve({
      readClaims: async () => {
        await logoutSession(world.run.cluster as unknown as SessionStore, world.keys, {
          prefixedRefreshToken: `refresh:${login.refreshToken}`
        })

        return { email: ADMIN_EMAIL }
      }
    })
    const before = new Set(sessionKeys())

    world.report.mockClear()

    const answer = await world.refresh(server.url, { cookie: login.cookie })
    const written = sessionKeys().filter((key) => !before.has(key))

    expect(answer.status).toBe(498)
    expect(answer.setCookie).toEqual([])
    expect(written).toHaveLength(2)
    expect(await Promise.all(written.map((key) => world.run.cluster.exists(key)))).toEqual([0, 0])
    expect(await auditRows(family)).toEqual([])
    expect(world.report).not.toHaveBeenCalled()
  })
})

describe('the session cap', () => {
  it('refuses a session past its absolute cap, kills its family and writes no audit row (only a reuse is audited)', async () => {
    const login = await world.login()
    const refreshKey = world.keys.session(`refresh:${login.refreshToken}`)
    const familyId = await familyOf(login.refreshToken)

    // The hash is written again with its signature: an edited field alone would be refused as an unsigned session, not as an old one.
    await seedSealed(store(), refreshKey, {
      ...(await unsealed(store(), refreshKey)),
      originalLogin: String(Date.now() - 2 * 24 * 60 * 60 * 1000)
    })

    const answer = await world.refresh(url, { cookie: login.cookie })

    expect(answer.status).toBe(498)
    expect(answer.setCookie).toEqual([])
    expect(await accessOf(login.accessToken)).toBeUndefined()
    expect(await auditRows(familyId)).toEqual([])
  })
})

describe('the rate limits', () => {
  it('answers 429 once one lineage has minted its twenty pairs of the hour', async () => {
    let cookie = (await world.login()).cookie
    const statuses: number[] = []

    for (let round = 0; round < RATE_LIMITS.refreshFamily.limit + 1; round += 1) {
      const answer = await world.refresh(url, { cookie })

      statuses.push(answer.status)
      if (answer.status === 200) cookie = world.cookieFrom(answer)
    }

    expect(statuses.slice(0, RATE_LIMITS.refreshFamily.limit)).toEqual(Array<number>(RATE_LIMITS.refreshFamily.limit).fill(200))
    expect(statuses.slice(RATE_LIMITS.refreshFamily.limit)).toEqual([429])
  })

  it('answers 429 once one token has been presented twenty times in a minute, whatever came of each attempt', async () => {
    const login = await world.login()
    const statuses: number[] = []

    for (let attempt = 0; attempt < RATE_LIMITS.refreshToken.limit + 1; attempt += 1) {
      statuses.push((await world.refresh(url, { cookie: login.cookie })).status)
    }

    expect(statuses[0]).toBe(200)
    expect(statuses.slice(1, RATE_LIMITS.refreshToken.limit)).toEqual(
      Array<number>(RATE_LIMITS.refreshToken.limit - 1).fill(409)
    )
    expect(statuses[RATE_LIMITS.refreshToken.limit]).toBe(429)
  })
})
