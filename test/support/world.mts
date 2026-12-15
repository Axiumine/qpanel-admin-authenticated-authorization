import { randomBytes } from 'node:crypto'

import { ADMIN_ID, type Database } from '@axiumine/qpanel-common/db/schema'
import { KEYGRIP_ALGORITHM, readKek, readKeygrip, seedKeygrip } from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace, type SigningKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import { createSession } from '@axiumine/qpanel-common/session/lifecycle'
import type { SessionStore } from '@axiumine/qpanel-common/session/sessionData'
import Keygrip from 'keygrip'
import type { Kysely } from 'kysely'
import { type Mock, vi } from 'vitest'

import type { ReadClaims } from '../../src/auth/adminClaims.mts'
import { ENDPOINT } from '../../src/config.mts'
import type { Report } from '../../src/report.mts'
import { createServer, listen, type ServerDeps } from '../../src/server.mts'
import { openTestDatabase } from './postgres.mts'
import { openRedisTestRun, type RedisTestRun } from './redis.mts'
import { TEST_SIGNER } from './sessionKeys.mts'

export const ADMIN_EMAIL = 'admin@example.test'

/** What a refresh answered, reduced to what the tests read. */
export interface Answer {
  status: number
  /** The parsed JSON body. */
  body: Record<string, unknown>
  /** The raw `Set-Cookie` lines. */
  setCookie: string[]
}

/** A login, as the login service would have made it: the session helpers of qpanel-common, under the run's prefix, nothing else. */
export interface Login {
  accessToken: string
  refreshToken: string
  /** The `Cookie` header the browser would send: the token and its signature. */
  cookie: string
}

export interface World {
  run: RedisTestRun
  /** The run's keyspace, holding the signer the service holds: what `login` and the rotation write is signed with it. */
  keys: SigningKeyspace
  db: Kysely<Database>
  kekText: string
  keygrip: Keygrip
  report: Mock<Report>
  /** Signs `refresh_token=<token>` the way the app signs it. */
  signedCookie(refreshToken: string): string
  /** `createSession` for an account, then the signed cookie that goes with it. */
  login(adminId?: string, rememberMe?: boolean): Promise<Login>
  /** Starts the real server on a free port, over this world's Redis and PostgreSQL. */
  serve(overrides?: Partial<ServerDeps>): Promise<{ url: string; stop(): Promise<void> }>
  /** POSTs the `refresh` mutation. */
  refresh(url: string, headers?: Record<string, string>): Promise<Answer>
  /** Rebuilds the `Cookie` header from the cookies an answer set, after checking that the pair verifies. */
  cookieFrom(answer: Answer): string
  close(): Promise<void>
}

const REFRESH = JSON.stringify({ query: 'mutation { refresh { status accessToken } }' })

/**
 * A key set of its own: the Redis cluster as `qpanel_dev` under a prefix no other run shares, a Keygrip record seeded there with
 * a KEK minted for the run, and the test database as `qpanel_test_app`. Everything the run wrote to Redis is deleted by `close()`.
 */
export async function openWorld(): Promise<World> {
  const run = await openRedisTestRun()
  const keys = createKeyspace(run.prefix, TEST_SIGNER)
  const kekText = randomBytes(32).toString('base64')
  const store = run.cluster as unknown as SessionStore & Parameters<typeof seedKeygrip>[0]

  await seedKeygrip(store, keys, readKek(kekText))

  const record = await readKeygrip(store, keys, readKek(kekText))
  const keygrip = new Keygrip(
    record.keys.map((key) => key.material),
    KEYGRIP_ALGORITHM
  )
  const db = openTestDatabase()
  const report = vi.fn<Report>()
  const servers: { stop(): Promise<void> }[] = []

  const signedCookie = (refreshToken: string) =>
    `refresh_token=${refreshToken}; refresh_token.sig=${keygrip.sign(`refresh_token=${refreshToken}`)}`
  const readClaims: ReadClaims = () => Promise.resolve({ email: ADMIN_EMAIL })

  return {
    run,
    keys,
    db,
    kekText,
    keygrip,
    report,
    signedCookie,
    login: async (adminId = ADMIN_ID, rememberMe = false) => {
      const tokens = await createSession(store, keys, { adminId, claims: { email: ADMIN_EMAIL }, rememberMe })

      return { ...tokens, cookie: signedCookie(tokens.refreshToken) }
    },
    serve: async (overrides = {}) => {
      const created = await createServer({
        redis: store,
        keys,
        keygrip,
        readClaims,
        db,
        report,
        checkDependencies: () => Promise.resolve(),
        introspection: true,
        trustProxy: false,
        ...overrides
      })
      const port = await listen(created.httpServer, 0, '127.0.0.1')
      const handle = { url: `http://127.0.0.1:${String(port)}`, stop: () => created.apolloServer.stop() }

      servers.push(handle)

      return handle
    },
    refresh: async (url, headers = {}) => {
      const response = await fetch(`${url}${ENDPOINT}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: REFRESH
      })

      return {
        status: response.status,
        body: (await response.json()) as Record<string, unknown>,
        setCookie: response.headers.getSetCookie()
      }
    },
    cookieFrom: (answer) => {
      const value = (name: string) => {
        const line = answer.setCookie.find((candidate) => candidate.startsWith(`${name}=`)) ?? ''

        return line.slice(name.length + 1).split(';')[0]
      }
      const token = value('refresh_token')
      const signature = value('refresh_token.sig')

      if (!token || !signature) throw new Error('the answer set no refresh cookie pair')
      if (!keygrip.verify(`refresh_token=${token}`, signature)) throw new Error('the refresh cookie pair does not verify')

      return `refresh_token=${token}; refresh_token.sig=${signature}`
    },
    close: async () => {
      for (const server of servers.splice(0)) await server.stop()
      await db.destroy()
      await run.close()
    }
  }
}

/** The bare refresh token (the uuid) of a `Cookie` header. */
export const refreshTokenOf = (cookie: string): string => /refresh_token=([^;]+)/.exec(cookie)?.[1] ?? ''
