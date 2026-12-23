import { redisClient } from '@axiumine/koa-utils/dataSources/Redis'
import { ADMIN_ID } from '@axiumine/qpanel-common/db/schema'
import { RefreshRefusedError } from '@axiumine/qpanel-common/session/errors'
import {
  KEYGRIP_ALGORITHM,
  listKeygripHolders,
  readKek,
  readKeygrip,
  rotateKeygrip
} from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import Keygrip from 'keygrip'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createReadClaims } from '../../src/auth/adminClaims.mts'
import { ENDPOINT } from '../../src/config.mts'
import { start } from '../../src/start.mts'
import { testDatabaseUrl } from '../support/postgres.mts'
import { OTHER_SIGNING_KEY, TEST_SIGNING_KEY, TEST_VERIFY_KEY } from '../support/sessionKeys.mts'
import { openWorld, type World } from '../support/world.mts'

/**
 * `start()` over the real thing: the Redis client of `@axiumine/koa-utils` (a singleton built from the environment of this
 * process), the real Keygrip record of a namespace the run seeded, and the real test database. The environment handed to `start` is
 * this run's: its own `REDIS_KEY`, a KEK minted for it, the key its sessions are signed with, and the test database as the app role.
 */
let world: World
const services: { stop(): Promise<void> }[] = []

const envFor = (overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...process.env,
  PORT: '0',
  NODE_ENV: 'test',
  REDIS_KEY: world.run.prefix,
  KEYGRIP_KEK: world.kekText,
  SESSION_SIGNING_KEY: TEST_SIGNING_KEY,
  // Never the one of the workspace's env file, which belongs to another signing key.
  SESSION_VERIFY_KEY: undefined,
  DATABASE_URL: testDatabaseUrl(),
  ...overrides
})

const boot = async (overrides: NodeJS.ProcessEnv = {}, keygripPollMs?: number) => {
  const service = await start(envFor(overrides), world.report, keygripPollMs)

  services.push(service)

  return { ...service, url: `http://127.0.0.1:${String(service.port)}` }
}

beforeAll(() => {
  // koa-utils adds an error listener to its one client every time it connects, and this file connects once per test.
  redisClient.setMaxListeners(100)
})

beforeEach(async () => {
  world = await openWorld()
})

afterEach(async () => {
  for (const service of services.splice(0)) await service.stop()
  await world.close()
})

describe('start, against the real datastores', () => {
  it('serves /health only once Redis, the Keygrip record and PostgreSQL all answer', async () => {
    const service = await boot()
    const response = await fetch(`${service.url}/health`)

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'OK' })
  })

  it('answers ping with no cookie', async () => {
    const service = await boot()
    const response = await fetch(`${service.url}${ENDPOINT}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ ping }' })
    })

    expect(await response.json()).toEqual({ data: { ping: 'pong' } })
  })

  it('verifies the cookie against the keys of the stored record, and refuses a session whose admin does not exist', async () => {
    const service = await boot()
    // `admin.id` is 1 by a CHECK constraint, so a session for account 2 can never name a row, whatever the table holds.
    const login = await world.login('2')
    const answer = await world.refresh(service.url, { cookie: login.cookie })

    expect(answer.status).toBe(498)
    expect(answer.setCookie).toEqual([])
  })

  it('refuses a session whose account id is not a number the same way', async () => {
    const service = await boot()
    const login = await world.login('not-a-number')

    expect((await world.refresh(service.url, { cookie: login.cookie })).status).toBe(498)
  })

  it('refuses a forged cookie before it reads a session', async () => {
    const service = await boot()
    const login = await world.login()

    expect(
      (await world.refresh(service.url, { cookie: `refresh_token=${login.refreshToken}; refresh_token.sig=forged` })).status
    ).toBe(401)
    expect(world.report).not.toHaveBeenCalled()
  })

  it('takes a rotated key set without a restart: a cookie signed with the new key is verified, and one of the old still is', async () => {
    const service = await boot({}, 25)
    const keys = createKeyspace(world.run.prefix)
    const kek = readKek(world.kekText)
    const store = redisClient as unknown as Parameters<typeof rotateKeygrip>[0]

    world.run.track(keys.keygripHolders())
    await rotateKeygrip(store, keys, kek)

    const record = await readKeygrip(store, keys, kek)
    const signer = new Keygrip([String(record.keys[0]?.material)], KEYGRIP_ALGORITHM)
    // Account 2 names no row, so a cookie that verifies ends in a 498 and one that does not in a 401.
    const login = await world.login('2')
    const signedWithTheNewKey = `refresh_token=${login.refreshToken}; refresh_token.sig=${signer.sign(`refresh_token=${login.refreshToken}`)}`

    await vi.waitFor(async () => expect(await listKeygripHolders(store, keys)).toMatchObject([{ version: record.version }]))

    expect((await world.refresh(service.url, { cookie: signedWithTheNewKey })).status).toBe(498)
    expect((await world.refresh(service.url, { cookie: (await world.login('2')).cookie })).status).toBe(498)
    expect(world.report).not.toHaveBeenCalled()
  })

  it('shuts down gracefully, stops answering, and can be started again in the same process', async () => {
    const first = await boot()

    expect((await fetch(`${first.url}/health`)).status).toBe(200)

    await first.stop()
    services.splice(0)

    await expect(fetch(`${first.url}/health`)).rejects.toThrow()

    const second = await boot()

    expect((await fetch(`${second.url}/health`)).status).toBe(200)
  })

  it('refuses to boot, and closes what it opened, when this namespace was never seeded', async () => {
    await expect(start(envFor({ REDIS_KEY: `${world.run.prefix}unseeded:` }), world.report)).rejects.toMatchObject({
      name: 'KeygripError',
      code: 'KEYGRIP_RECORD_MISSING'
    })

    // closed means a second boot, on the seeded namespace, finds Redis connectable again
    expect((await fetch(`${(await boot()).url}/health`)).status).toBe(200)
  })

  it('refuses to boot when the KEK is not the one that wrapped the record', async () => {
    const other = Buffer.alloc(32, 7).toString('base64')

    await expect(start(envFor({ KEYGRIP_KEK: other }), world.report)).rejects.toMatchObject({
      name: 'KeygripError',
      code: 'KEYGRIP_KEK_MISMATCH'
    })
  })

  it('boots when SESSION_VERIFY_KEY is the public key of the signing key, and refuses to when it is another', async () => {
    const service = await boot({ SESSION_VERIFY_KEY: TEST_VERIFY_KEY })

    expect((await fetch(`${service.url}/health`)).status).toBe(200)

    const error: unknown = await start(
      envFor({ SESSION_SIGNING_KEY: OTHER_SIGNING_KEY, SESSION_VERIFY_KEY: TEST_VERIFY_KEY }),
      world.report
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('SESSION_VERIFY_KEY')
    expect((error as Error).message).not.toContain(TEST_VERIFY_KEY)
    expect((error as Error).message).not.toContain(OTHER_SIGNING_KEY)
  })

  it('refuses to boot when PostgreSQL cannot be reached, without quoting the URL', async () => {
    const unreachable = 'postgresql://nobody:xxxxxxxxxx-not-a-password@127.0.0.1:1/qpanel_test'
    const error: unknown = await start(envFor({ DATABASE_URL: unreachable }), world.report).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect(String((error as Error).message)).not.toContain('xxxxxxxxxx')
  })

  it('refuses to boot with a missing variable, naming it and nothing else', async () => {
    await expect(start(envFor({ DATABASE_URL: '' }), world.report)).rejects.toThrow(
      'Missing required environment variables: DATABASE_URL'
    )
  })

  it('has no PostgreSQL URL of this process in its error when one is not a PostgreSQL URL', async () => {
    // Written apart from the address: inside it, the release scan takes the made-up password for a real one.
    const madeUp = 'hunter2'
    const url = `https://user:${madeUp}@example.test/db`
    const error: unknown = await start(envFor({ DATABASE_URL: url }), world.report).catch((caught: unknown) => caught)

    expect(String((error as Error).message)).not.toContain(madeUp)
  })
})

describe('the real SQL of the claims read', () => {
  it('runs against the real admin table: an email when the row exists, the refusal of an expired token when it does not', async () => {
    const outcome = await createReadClaims(world.db)(ADMIN_ID).then(
      (claims) => ({ claims }),
      (error: unknown) => ({ error })
    )

    if ('claims' in outcome) {
      expect(Object.keys(outcome.claims)).toEqual(['email'])
      expect(typeof outcome.claims['email']).toBe('string')
    } else {
      expect(outcome.error).toBeInstanceOf(RefreshRefusedError)
      expect((outcome.error as RefreshRefusedError).reason).toBe('missing')
    }
  })

  it('finds no admin with an id that the singleton constraint forbids', async () => {
    const error: unknown = await createReadClaims(world.db)('2').catch((caught: unknown) => caught)

    expect((error as RefreshRefusedError).reason).toBe('missing')
  })
})
