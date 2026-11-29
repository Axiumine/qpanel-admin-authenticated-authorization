import { ADMIN_ID } from '@thedoctorweb_agency/qpanel-common/db/schema'
import { hashSessionToken } from '@thedoctorweb_agency/qpanel-common/session/digest'
import { RATE_LIMITS } from '@thedoctorweb_agency/qpanel-common/session/rateLimit'
import { logoutSession } from '@thedoctorweb_agency/qpanel-common/session/revoke'
import { readAccessSession, type SessionStore } from '@thedoctorweb_agency/qpanel-common/session/sessionData'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ADMIN_EMAIL, openWorld, refreshTokenOf, type World } from '../support/world.mts'

/**
 * The refresh service over the real thing: the session helpers of qpanel-common on a real 3-master Redis cluster (as `qpanel_dev`,
 * under `qpanel_dev:test:<run id>:`), the audit write on the real test database (as `qpanel_test_app`), and a server on a free
 * port. Sessions are created the way login creates them (`createSession`) and never through the login service. The `admin` row is
 * never written: the claims are read by a stand-in here, and the real SQL of the read is proved in `adminClaims.test.mts`.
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

/** The audit rows of one session family, read back through the app role (which can SELECT but not UPDATE or DELETE). */
const auditRows = (familyId: string) => world.db.selectFrom('auditEvent').selectAll().where('entityId', '=', familyId).execute()

/** The family id of a refresh session, read from its hash. */
async function familyOf(refreshToken: string): Promise<string> {
  const hash = await world.run.cluster.hGetAll(world.keys.session(`refresh:${refreshToken}`))

  return hash['familyId'] ?? ''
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
    const before = await world.run.cluster.hGetAll(world.keys.session(`refresh:${login.refreshToken}`))
    const answer = await world.refresh(url, { cookie: login.cookie })
    const after = await world.run.cluster.hGetAll(world.keys.session(`refresh:${refreshTokenOf(world.cookieFrom(answer))}`))

    expect(after['familyId']).toBe(before['familyId'])
    expect(after['originalLogin']).toBe(before['originalLogin'])
    expect(after['sessionCapDays']).toBe('30')
    expect(after['adminId']).toBe(ADMIN_ID)

    // the key lives for what is left of the cap, measured from the first login, and not for a fresh 30 days
    const ttl = await world.run.cluster.ttl(world.keys.session(`refresh:${refreshTokenOf(world.cookieFrom(answer))}`))
    const left = (Number(before['originalLogin']) + 30 * 24 * 60 * 60 * 1000 - Date.now()) / 1000

    expect(ttl).toBeLessThanOrEqual(Math.ceil(left))
    expect(ttl).toBeGreaterThan(left - 60)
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

    await world.run.cluster.hSet(refreshKey, { originalLogin: String(Date.now() - 2 * 24 * 60 * 60 * 1000) })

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
