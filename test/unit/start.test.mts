import { randomBytes } from 'node:crypto'
import net from 'node:net'

import { ApolloServer } from '@apollo/server'
import { KeygripError, SessionInputError } from '@axiumine/qpanel-common/session/errors'
import {
  createKeygripRing,
  KEYGRIP_ALGORITHM,
  KEYGRIP_POLL_MS,
  type KeygripRing,
  listKeygripHolders,
  readKek,
  readKeygrip,
  rotateKeygrip,
  seedKeygrip
} from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import { type SessionSigner, sessionVerifyKeyOf } from '@axiumine/qpanel-common/session/sessionSignature'
import Keygrip from 'keygrip'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

/** What the module under test sees of Redis and of the database factory: both are stand-ins, and every call is recorded. */
const world = vi.hoisted(() => {
  const hashes = new Map<string, Record<string, string>>()
  const calls: string[] = []

  return {
    hashes,
    calls,
    redisClient: {
      hGetAll: (key: string) => Promise.resolve({ ...hashes.get(key) }),
      hSet: (key: string, value: Record<string, string>) => {
        hashes.set(key, { ...hashes.get(key), ...value })

        return Promise.resolve(1)
      },
      hDel: (key: string, field: string) => {
        const { [field]: removed, ...rest } = hashes.get(key) ?? {}

        hashes.set(key, rest)

        return Promise.resolve(removed === undefined ? 0 : 1)
      },
      expire: () => Promise.resolve(true),
      // A rotation claims its version with `SET NX` and gives the claim back with `DEL`.
      set: (key: string) => {
        if (hashes.has(key)) return Promise.resolve(null)

        hashes.set(key, {})

        return Promise.resolve('OK')
      },
      del: (key: string) => Promise.resolve(hashes.delete(key) ? 1 : 0),
      exists: vi.fn((key: string) => Promise.resolve(hashes.has(key) ? 1 : 0))
    },
    RedisConnect: vi.fn(),
    RedisDisconnect: vi.fn(),
    createDatabase: vi.fn()
  }
})

vi.mock('@axiumine/koa-utils/dataSources/Redis', () => ({
  redisClient: world.redisClient,
  RedisConnect: world.RedisConnect,
  RedisDisconnect: world.RedisDisconnect
}))
vi.mock('@axiumine/qpanel-common/db/createDatabase', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@axiumine/qpanel-common/db/createDatabase')>()),
  createDatabase: world.createDatabase
}))
// The real `createKeyspace`, watched: what `start` hands it as the signer is what every session this service writes is signed with.
vi.mock('@axiumine/qpanel-common/session/keyspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@axiumine/qpanel-common/session/keyspace')>()

  return { ...actual, createKeyspace: vi.fn(actual.createKeyspace) }
})

import { ConfigError, SERVICE_NAME } from '../../src/config.mts'
import type { Report } from '../../src/report.mts'
import { DB_POOL_SIZE, start } from '../../src/start.mts'
import { createFakeDatabase } from '../support/fakeDatabase.mts'
import { OTHER_SIGNER, OTHER_SIGNING_KEY, TEST_SIGNER, TEST_SIGNING_KEY, TEST_VERIFY_KEY } from '../support/sessionKeys.mts'

// The real key ring, its `stop` watched: it ends a timer, which nothing else shows.
vi.mock('@axiumine/qpanel-common/session/keygrip', async (importOriginal) => {
  const original = await importOriginal<typeof import('@axiumine/qpanel-common/session/keygrip')>()
  const watchedRing = vi.fn((...args: Parameters<typeof original.createKeygripRing>) => {
    const ring = original.createKeygripRing(...args)
    vi.spyOn(ring, 'stop')

    return ring
  })

  return { ...original, createKeygripRing: watchedRing }
})

const PREFIX = 'qpanel_dev:test:start-unit:'
const kekText = randomBytes(32).toString('base64')
// The Keygrip commands touch no session, so their keyspace holds no session key.
const keys = createKeyspace(PREFIX)

const validEnv = (): NodeJS.ProcessEnv => ({
  PORT: '0',
  KEYGRIP_KEK: kekText,
  REDIS_IS_CLUSTER: '1',
  REDIS_DB1_HOST: 'h1',
  REDIS_DB1_PORT: '1',
  REDIS_DB2_HOST: 'h2',
  REDIS_DB2_PORT: '2',
  REDIS_DB3_HOST: 'h3',
  REDIS_DB3_PORT: '3',
  REDIS_USERNAME: 'qpanel_dev',
  REDIS_PASSWORD: 'made-up',
  REDIS_KEY: PREFIX,
  SESSION_SIGNING_KEY: TEST_SIGNING_KEY,
  DATABASE_URL: 'postgres://made:up@localhost:1/none',
  NODE_ENV: 'test'
})

let fake: ReturnType<typeof createFakeDatabase>
let report: Mock<Report>
const started: { stop: () => Promise<void> }[] = []

beforeEach(async () => {
  world.hashes.clear()
  world.calls.length = 0
  world.redisClient.exists.mockClear()
  world.RedisConnect.mockReset().mockImplementation(() => {
    world.calls.push('redis:connect')

    return Promise.resolve()
  })
  world.RedisDisconnect.mockReset().mockImplementation(() => {
    world.calls.push('redis:disconnect')

    return Promise.resolve()
  })
  fake = createFakeDatabase(
    (query) => {
      world.calls.push(`pg:${query.sql}`)

      return []
    },
    () => world.calls.push('pg:destroy')
  )
  world.createDatabase.mockReset().mockReturnValue(fake.db)
  report = vi.fn<Report>()
  // The record every sibling service reads: seeded the way the operator's CLI seeds it.
  await seedKeygrip(world.redisClient, keys, readKek(kekText))
})

afterEach(async () => {
  for (const service of started.splice(0)) await service.stop().catch(() => undefined)
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const boot = async (env = validEnv(), keygripPollMs?: number) => {
  const service = await start(env, report, keygripPollMs)

  started.push(service)

  return service
}

describe('start', () => {
  it('connects Redis, reads the Keygrip record, probes PostgreSQL, and serves on the port it was given', async () => {
    const service = await boot()

    expect(service.port).toBeGreaterThan(0)
    expect(world.calls).toEqual(['redis:connect', 'pg:select 1'])

    const response = await fetch(`http://127.0.0.1:${String(service.port)}/health`)

    expect(response.status).toBe(200)
    expect(world.redisClient.exists).toHaveBeenCalledWith(keys.keygrip())
    expect(world.calls).toEqual(['redis:connect', 'pg:select 1', 'pg:select 1'])
  })

  it('builds a three-connection pool for the app role, named after the service, whose errors it reports', async () => {
    await boot()

    expect(DB_POOL_SIZE).toBe(3)
    expect(world.createDatabase).toHaveBeenCalledTimes(1)
    expect(world.createDatabase).toHaveBeenCalledWith({
      connectionString: 'postgres://made:up@localhost:1/none',
      max: 3,
      applicationName: SERVICE_NAME,
      onPoolError: expect.any(Function) as unknown
    })

    const options = world.createDatabase.mock.calls[0]?.[0] as { onPoolError: (error: Error) => void }
    const dropped = new Error('terminating connection')

    options.onPoolError(dropped)

    expect(report).toHaveBeenCalledWith(dropped, 'idle PostgreSQL client')
  })

  it('signs and verifies with every key of the stored record', async () => {
    const service = await boot()
    const response = await fetch(`http://127.0.0.1:${String(service.port)}/admin-authenticated-authorization`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'refresh_token=x; refresh_token.sig=not-a-signature' },
      body: JSON.stringify({ query: 'mutation { refresh { status } }' })
    })

    // A forged signature is refused by the Keygrip the service built from the record (401), before any Redis session read.
    expect(response.status).toBe(401)
  })

  // S-01, ADR-053: every session this service writes carries a signature made with SESSION_SIGNING_KEY, and with no other key.
  it('hands createKeyspace a signer made from SESSION_SIGNING_KEY', async () => {
    const watched = vi.mocked(createKeyspace)

    watched.mockClear()
    await boot()

    expect(watched).toHaveBeenCalledTimes(1)

    const [prefix, sessions] = watched.mock.calls[0] as unknown as [string, SessionSigner]
    const key = `${PREFIX}${'a'.repeat(64)}`
    const stored = sessions.seal(key, { adminId: '1' })

    expect(prefix).toBe(PREFIX)
    expect(stored).toHaveProperty('sig')
    expect(TEST_SIGNER.open(key, stored)).toEqual({ adminId: '1' })
    expect(OTHER_SIGNER.open(key, stored)).toEqual({})
  })

  it.each([
    ['the public key of the signing key', TEST_VERIFY_KEY],
    ['empty', '']
  ])('boots when SESSION_VERIFY_KEY is %s', async (_label, value) => {
    const service = await boot({ ...validEnv(), SESSION_VERIFY_KEY: value })

    expect(service.port).toBeGreaterThan(0)
    expect((await fetch(`http://127.0.0.1:${String(service.port)}/health`)).status).toBe(200)
  })

  it('stops the HTTP server, then PostgreSQL, then Redis, and stops answering', async () => {
    const service = await boot()
    const original = ApolloServer.prototype.stop
    const stop = vi.spyOn(ApolloServer.prototype, 'stop').mockImplementation(function (this: ApolloServer<never>) {
      world.calls.push('apollo:stop')

      return original.call(this)
    })

    world.calls.length = 0
    await service.stop()

    expect(stop).toHaveBeenCalledTimes(1)
    expect(fake.destroy).toHaveBeenCalledTimes(1)
    expect(world.calls).toEqual(['apollo:stop', 'pg:destroy', 'redis:disconnect'])
    await expect(fetch(`http://127.0.0.1:${String(service.port)}/health`)).rejects.toThrow()
  })

  it('reads process.env when it is given no environment', async () => {
    vi.stubEnv('PORT', '')

    await expect(start()).rejects.toThrow(/PORT/)
  })
})

describe('the Keygrip watch', () => {
  /** The watchers that say which version they hold, as the operator's `keygrip status` reads them. */
  const holders = () => listKeygripHolders(world.redisClient, keys)

  it('says which version it holds, takes a rotation without a restart, and ends when the service stops', async () => {
    const service = await boot(validEnv(), 10)

    await vi.waitFor(async () => expect(await holders()).toMatchObject([{ service: SERVICE_NAME, version: 1 }]))
    await rotateKeygrip(world.redisClient, keys, readKek(kekText))
    await vi.waitFor(async () => expect(await holders()).toMatchObject([{ service: SERVICE_NAME, version: 2 }]))

    // The Keygrip of the live service has the new key: a cookie signed with it is no longer refused for its signature (401).
    const record = await readKeygrip(world.redisClient, keys, readKek(kekText))
    const pair = 'refresh_token=x'
    const signature = new Keygrip([String(record.keys[0]?.material)], KEYGRIP_ALGORITHM).sign(pair)
    const response = await fetch(`http://127.0.0.1:${String(service.port)}/admin-authenticated-authorization`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `${pair}; refresh_token.sig=${signature}` },
      body: JSON.stringify({ query: 'mutation { refresh { status } }' })
    })

    expect(response.status).not.toBe(401)
    report.mockClear()

    await service.stop()

    await expect(holders()).resolves.toEqual([])

    const reads = vi.spyOn(world.redisClient, 'hGetAll')

    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(reads).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalled()
  })

  it('ends the wait of the key ring with the service', async () => {
    vi.mocked(createKeygripRing).mockClear()
    const service = await boot()

    await service.stop()

    expect((vi.mocked(createKeygripRing).mock.results[0]?.value as KeygripRing).stop).toHaveBeenCalledOnce()
  })

  it('polls no sooner than KEYGRIP_POLL_MS unless it is told otherwise', async () => {
    const reads = vi.spyOn(world.redisClient, 'hGetAll')
    const timers = vi.spyOn(globalThis, 'setTimeout')

    await boot()
    await vi.waitFor(() => expect(timers).toHaveBeenCalledWith(expect.any(Function), KEYGRIP_POLL_MS))

    expect(reads).toHaveBeenCalled()
  })

  it('goes on serving when the record cannot be read, and reports that without any of it', async () => {
    const service = await boot(validEnv(), 10)
    const unreadable = 'bm90LWEta2V5Z3JpcC1yZWNvcmQtaG93ZXZlci1sb25n'

    world.hashes.set(keys.keygrip(), { version: '2', wrapped: unreadable, fp: 'ffffffffffff' })

    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(expect.any(KeygripError), 'Keygrip reload failed'))

    const [error] = report.mock.calls[0] as [KeygripError, string]

    expect(error).toMatchObject({ code: 'KEYGRIP_KEK_MISMATCH' })
    expect(`${error.message} ${String(error.stack)}`).not.toContain(unreadable)
    expect(`${error.message} ${String(error.stack)}`).not.toContain(kekText)
    await expect(holders()).resolves.toMatchObject([{ version: 1 }])
    expect((await fetch(`http://127.0.0.1:${String(service.port)}/health`)).status).toBe(200)
  })
})

describe('start, refused before any I/O', () => {
  const untouched = () => {
    expect(world.createDatabase).not.toHaveBeenCalled()
    expect(world.RedisConnect).not.toHaveBeenCalled()
    expect(world.RedisDisconnect).not.toHaveBeenCalled()
  }

  it('refuses a missing variable, naming it', async () => {
    const env = validEnv()

    delete env['DATABASE_URL']

    await expect(start(env, report)).rejects.toThrow(new ConfigError('Missing required environment variables: DATABASE_URL'))
    untouched()
  })

  it.each([
    ['missing', undefined],
    ['empty', '']
  ])('refuses a SESSION_SIGNING_KEY that is %s, naming it', async (_label, value) => {
    const env = validEnv()

    if (value === undefined) delete env['SESSION_SIGNING_KEY']
    else env['SESSION_SIGNING_KEY'] = value

    await expect(start(env, report)).rejects.toThrow(
      new ConfigError('Missing required environment variables: SESSION_SIGNING_KEY')
    )
    untouched()
  })

  it.each([
    ['too short', Buffer.alloc(16, 7).toString('base64')],
    ['too long', Buffer.alloc(33, 7).toString('base64')],
    ['not base64', 'this is not base64, and it is as long as a key would be'],
    ['written with a trailing newline', `${TEST_SIGNING_KEY}\n`]
  ])('refuses a SESSION_SIGNING_KEY that is %s, naming it and quoting none of it', async (_label, value) => {
    const error: unknown = await start({ ...validEnv(), SESSION_SIGNING_KEY: value }, report).catch((caught: unknown) => caught)
    const message = (error as Error).message

    expect(error).toBeInstanceOf(SessionInputError)
    expect(message).toContain('SESSION_SIGNING_KEY')
    expect(message).not.toContain(value)
    expect(message).not.toContain(TEST_SIGNING_KEY)
    untouched()
  })

  // The readers (resource, logout) are given the public key: a writer that is told another one stops, instead of signing sessions
  // that no reader would accept.
  it.each([
    ['the public key of another signing key', sessionVerifyKeyOf(OTHER_SIGNING_KEY)],
    ['the signing key itself, by mistake', TEST_SIGNING_KEY],
    ['not a key at all', 'garbage-verify-key-text']
  ])('refuses a SESSION_VERIFY_KEY that is %s, naming both variables and quoting no key', async (_label, value) => {
    const error: unknown = await start({ ...validEnv(), SESSION_VERIFY_KEY: value }, report).catch((caught: unknown) => caught)
    const message = (error as Error).message

    expect(error).toBeInstanceOf(Error)
    expect(message).toContain('SESSION_VERIFY_KEY')
    expect(message).toContain('SESSION_SIGNING_KEY')
    expect(message).not.toContain(value)
    expect(message).not.toContain(TEST_SIGNING_KEY)
    expect(message).not.toContain(TEST_VERIFY_KEY)
    untouched()
  })

  it('refuses a REDIS_KEY that names no environment', async () => {
    await expect(start({ ...validEnv(), REDIS_KEY: 'somebody_else:' }, report)).rejects.toBeInstanceOf(SessionInputError)
    untouched()
  })

  it('refuses a KEYGRIP_KEK that is not 32 bytes', async () => {
    await expect(start({ ...validEnv(), KEYGRIP_KEK: 'c2hvcnQ=' }, report)).rejects.toBeInstanceOf(KeygripError)
    untouched()
  })
})

describe('start, failing after something was opened', () => {
  it('refuses to boot when the Keygrip record is not there, and closes what it opened', async () => {
    world.hashes.clear()

    await expect(start(validEnv(), report)).rejects.toMatchObject({ name: 'KeygripError', code: 'KEYGRIP_RECORD_MISSING' })

    expect(world.RedisConnect).toHaveBeenCalledTimes(1)
    expect(world.RedisDisconnect).toHaveBeenCalledTimes(1)
    expect(fake.destroy).toHaveBeenCalledTimes(1)
    expect(fake.queries).toEqual([])
  })

  it('refuses to boot when the record was wrapped by another KEK', async () => {
    world.hashes.clear()
    await seedKeygrip(world.redisClient, keys, randomBytes(32))

    await expect(start(validEnv(), report)).rejects.toMatchObject({ name: 'KeygripError', code: 'KEYGRIP_KEK_MISMATCH' })
    expect(world.RedisDisconnect).toHaveBeenCalledTimes(1)
  })

  it('refuses to boot when PostgreSQL does not answer the probe, and closes both datastores', async () => {
    const down = new Error('connection refused')

    fake = createFakeDatabase(() => Promise.reject(down))
    world.createDatabase.mockReturnValue(fake.db)

    await expect(start(validEnv(), report)).rejects.toBe(down)

    expect(world.RedisDisconnect).toHaveBeenCalledTimes(1)
    expect(fake.destroy).toHaveBeenCalledTimes(1)
  })

  it('refuses to boot when the port is taken, and stops the HTTP server it had made', async () => {
    const taken = net.createServer()

    await new Promise<void>((resolve) => taken.listen(0, resolve))

    const port = (taken.address() as net.AddressInfo).port
    const stop = vi.spyOn(ApolloServer.prototype, 'stop')

    try {
      await expect(start({ ...validEnv(), PORT: String(port) }, report)).rejects.toMatchObject({ code: 'EADDRINUSE' })
    } finally {
      await new Promise((resolve) => taken.close(resolve))
    }

    expect(stop).toHaveBeenCalledTimes(1)
    expect(world.RedisDisconnect).toHaveBeenCalledTimes(1)
    expect(fake.destroy).toHaveBeenCalledTimes(1)
  })

  it('does not stop an HTTP server it never made', async () => {
    const stop = vi.spyOn(ApolloServer.prototype, 'stop')

    world.hashes.clear()
    await expect(start(validEnv(), report)).rejects.toBeInstanceOf(KeygripError)

    expect(stop).not.toHaveBeenCalled()
  })

  it('rethrows the failure that mattered even when closing a datastore fails too', async () => {
    const down = new Error('the probe failed')

    fake = createFakeDatabase(() => Promise.reject(down))
    world.createDatabase.mockReturnValue(fake.db)
    world.RedisDisconnect.mockRejectedValue(new Error('disconnect failed as well'))

    await expect(start(validEnv(), report)).rejects.toBe(down)
    expect(fake.destroy).toHaveBeenCalledTimes(1)
  })
})
