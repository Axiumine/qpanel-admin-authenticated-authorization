import { IncomingMessage, type Server, ServerResponse } from 'node:http'
import net, { Socket } from 'node:net'

import { ADMIN_ID } from '@axiumine/qpanel-common/db/schema'
import { RefreshRaceRetryError, RefreshRefusedError } from '@axiumine/qpanel-common/session/errors'
import { KEYGRIP_ALGORITHM } from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import Keygrip from 'keygrip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const lifecycle = vi.hoisted(() => ({ resolveRefreshSession: vi.fn(), rotateSession: vi.fn() }))

vi.mock('@axiumine/qpanel-common/session/lifecycle', () => lifecycle)

import { BODY_LIMIT, createServer, listen, MAX_RECURSIVE_SELECTIONS, type ServerDeps } from '../../src/server.mts'
import { createFakeDatabase } from '../support/fakeDatabase.mts'
import { TEST_SIGNER } from '../support/sessionKeys.mts'

const KEY = 'unit-test-only-signing-material-not-a-secret'
const TOKEN = '27119032-9043-4a9f-bd4c-9d06fd576290'
const FAMILY = '0b4f7b2e-8f55-4c1e-9d3a-6a1d2c7e9b10'
const ENDPOINT = '/admin-authenticated-authorization'
const keygrip = new Keygrip([KEY], KEYGRIP_ALGORITHM)
const cookie = `refresh_token=${TOKEN}; refresh_token.sig=${keygrip.sign(`refresh_token=${TOKEN}`)}`
const REFRESH = JSON.stringify({ query: 'mutation { refresh { status accessToken } }' })

type Running = Awaited<ReturnType<typeof createServer>> & { url: string }

const running: Running[] = []

/** Starts the whole server on a free port, over stand-ins for Redis and PostgreSQL. */
async function serve(overrides: Partial<ServerDeps> = {}): Promise<{ server: Running; deps: ServerDeps; rows: unknown[] }> {
  const rows: unknown[] = []
  const { db } = createFakeDatabase((query) => {
    if (query.sql.startsWith('insert into "qpanel"."audit_event"')) rows.push(query)

    return []
  })
  const deps: ServerDeps = {
    redis: {} as never,
    keys: createKeyspace('qpanel_dev:test:server:', TEST_SIGNER),
    keygrip,
    readClaims: () => Promise.resolve({ email: 'admin@example.test' }),
    db,
    report: vi.fn(),
    checkDependencies: () => Promise.resolve(),
    introspection: true,
    trustProxy: false,
    ...overrides
  }
  const created = await createServer(deps)
  const port = await listen(created.httpServer, 0, '127.0.0.1')
  const server = { ...created, url: `http://127.0.0.1:${String(port)}` }

  running.push(server)

  return { server, deps, rows }
}

const post = (server: Running, body: string, headers: Record<string, string> = {}) =>
  fetch(`${server.url}${ENDPOINT}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })

beforeEach(() => {
  lifecycle.resolveRefreshSession.mockReset()
  lifecycle.rotateSession.mockReset()
})

afterEach(async () => {
  for (const server of running.splice(0)) {
    await server.apolloServer.stop()
  }
})

// main.mts owns the signals. Apollo's own handlers (installed unless NODE_ENV is `test`) would stop the server a second time
// behind its back, and then raise the signal again.
describe('process signals', () => {
  it.each(['SIGINT', 'SIGTERM'] as const)('leaves %s to the entry point', async (signal) => {
    vi.stubEnv('NODE_ENV', 'development')

    try {
      const before = process.listenerCount(signal)

      await serve()

      expect(process.listenerCount(signal)).toBe(before)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('/health', () => {
  it('answers 200 OK with the time when the dependencies answer', async () => {
    const { server } = await serve()
    const response = await fetch(`${server.url}/health`)
    const body = (await response.json()) as { status: string; timestamp: string }

    expect(response.status).toBe(200)
    expect(body.status).toBe('OK')
    expect(new Date(body.timestamp).toISOString()).toBe(body.timestamp)
    expect(Math.abs(Date.now() - Date.parse(body.timestamp))).toBeLessThan(5000)
  })

  it('answers 503 UNAVAILABLE, and nothing about why, when a dependency does not answer', async () => {
    // Written apart from the address: inside it, the release scan takes the made-up password for a real one.
    const madeUp = 'hunter2'
    const refused = new Error(`redis://u:${madeUp}@10.0.0.9 refused`)
    const { server } = await serve({ checkDependencies: () => Promise.reject(refused) })
    const response = await fetch(`${server.url}/health`)
    const text = await response.text()

    expect(response.status).toBe(503)
    expect(JSON.parse(text)).toMatchObject({ status: 'UNAVAILABLE' })
    expect(text).not.toContain(madeUp)
  })

  it('needs no cookie and calls the check once per request', async () => {
    const checkDependencies = vi.fn(() => Promise.resolve())
    const { server } = await serve({ checkDependencies })

    await fetch(`${server.url}/health`)
    await fetch(`${server.url}/health`)

    expect(checkDependencies).toHaveBeenCalledTimes(2)
  })

  it('answers any method at exactly /health and nothing at a longer path', async () => {
    const { server } = await serve()

    expect((await fetch(`${server.url}/health`, { method: 'HEAD' })).status).toBe(200)
    expect((await fetch(`${server.url}/health/`)).status).toBe(404)
    expect((await fetch(`${server.url}/health/x`)).status).toBe(404)
  })
})

describe('the endpoint', () => {
  it('answers a query over POST', async () => {
    const { server } = await serve()
    const response = await post(server, JSON.stringify({ query: '{ ping }' }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ data: { ping: 'pong' } })
  })

  it.each(['GET', 'PUT', 'DELETE', 'PATCH'])('refuses %s with 405 and says what is allowed', async (method) => {
    const { server } = await serve()
    const response = await fetch(`${server.url}${ENDPOINT}?query=%7Bping%7D`, { method })

    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('POST')
    expect(await response.json()).toEqual({ message: 'Method Not Allowed', description: 'Use POST.' })
  })

  it('does not report a 4xx as a failure of the service', async () => {
    const { server, deps } = await serve()

    await fetch(`${server.url}${ENDPOINT}`)

    expect(deps.report).not.toHaveBeenCalled()
  })

  it.each(['/', '/other', `${ENDPOINT}/`, `${ENDPOINT}/x`, '/graphql'])('answers 404 for %s', async (path) => {
    const { server } = await serve()

    expect(
      (await fetch(`${server.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))
        .status
    ).toBe(404)
  })

  it('refuses a cross-site form post that carries no preflight header (CSRF prevention)', async () => {
    const { server } = await serve()
    const response = await post(server, JSON.stringify({ query: '{ ping }' }), { 'content-type': 'text/plain' })

    expect(response.status).toBe(400)
    expect(await response.text()).toContain('Cross-Site Request Forgery')
  })

  it('refuses a body above the limit with 413 and accepts one just under it', async () => {
    const { server } = await serve()
    const padded = (size: number) => JSON.stringify({ query: '{ ping }', pad: 'a'.repeat(size) })

    expect(BODY_LIMIT).toBe('16kb')
    expect((await post(server, padded(17 * 1024))).status).toBe(413)
    expect((await post(server, padded(15 * 1024))).status).toBe(200)
  })

  it('does not parse a body that is not JSON', async () => {
    const { server } = await serve()
    const response = await fetch(`${server.url}${ENDPOINT}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'apollo-require-preflight': 'true' },
      body: 'query=%7Bping%7D'
    })

    expect(response.status).toBe(400)
  })

  // V8 quotes the body in its message (`Unexpected token 'h', "{"a": hunter2}" is not valid JSON`): a body with a password in it would
  // come back in the response.
  it.each([
    ['a value that is no JSON', '{"a": hunter2}'],
    ['an array with a bare word', '[hunter2]'],
    ['a literal cut short', '{"a":tru}'],
    ['text after the object', '{"query":"{ ping }"} hunter2'],
    ['a bad escape', '{"a": "hunter2\\x"}'],
    ['a key without quotes', '{hunter2: 1}'],
    ['an unfinished array', '[1, hunter2'],
    ['a bare string', '"hunter2"']
  ])('answers a body that is %s with a fixed message that quotes none of it', async (_label, body) => {
    const { server, deps } = await serve()
    const response = await post(server, body)
    const text = await response.text()

    expect(response.status).toBe(400)
    expect(JSON.parse(text)).toEqual({ message: 'Bad Request', description: 'The request body is not valid JSON.' })
    expect(text).not.toContain('hunter2')
    expect(deps.report).not.toHaveBeenCalled()
  })

  it('never puts a stack trace in an error response', async () => {
    const { server } = await serve()
    const response = await post(server, JSON.stringify({ query: '{ ping ' }))
    const body = (await response.json()) as { errors: { extensions: Record<string, unknown> }[] }

    expect(response.status).toBe(400)
    expect(body.errors[0]?.extensions['code']).toBe('GRAPHQL_PARSE_FAILED')
    expect(body.errors[0]?.extensions).not.toHaveProperty('stacktrace')
  })
})

// An alias runs the mutation again, and each run is a Redis round trip and a database read.
describe('one root field per operation', () => {
  const post1 = async (query: string) => {
    const { server, deps } = await serve()

    return { response: await post(server, JSON.stringify({ query })), deps }
  }

  it.each([
    ['two aliases of the mutation', 'mutation { a: refresh { status } b: refresh { status } }'],
    ['the mutation and a field in a fragment', 'mutation { refresh { status } ... { __typename } }'],
    ['two fields of the query', '{ ping other: ping }'],
    ['four hundred aliases', `mutation { ${Array.from({ length: 400 }, (_, i) => `a${i}: refresh { status }`).join(' ')} }`]
  ])('refuses %s, and runs none of it', async (_label, query) => {
    const { response, deps } = await post1(query)

    expect(response.status).toBe(400)
    expect(lifecycle.resolveRefreshSession).not.toHaveBeenCalled()
    expect(deps.report).not.toHaveBeenCalled()
  })

  it('answers a document that makes more selections than the limit allows, without running it', async () => {
    const { response } = await post1(`{ ping ${'... { __typename } '.repeat(MAX_RECURSIVE_SELECTIONS)}}`)

    expect(MAX_RECURSIVE_SELECTIONS).toBe(100)
    expect(response.status).toBe(400)
  })

  it('answers the one operation it has, whichever way it is written', async () => {
    const { response } = await post1('query Q { ...Go } fragment Go on QueriesApi { ping }')

    expect(response.status).toBe(200)
  })
})

describe('the client address', () => {
  // `X-Forwarded-For` is what the client wrote, with the address nginx saw appended at the end: only the last entry is nginx's.
  it('is the last X-Forwarded-For entry only, the one nginx appended, when the proxy is trusted', async () => {
    const { server } = await serve({ trustProxy: true })
    const request = Object.assign(new IncomingMessage(new Socket()), {
      headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.7' }
    })
    const context = server.app.createContext(request, new ServerResponse(request))

    expect(server.app.maxIpsCount).toBe(1)
    expect(context.ips).toEqual(['198.51.100.7'])
    expect(context.ip).toBe('198.51.100.7')
  })

  it('is the socket address when the proxy is not trusted, whatever the header says', async () => {
    const { server } = await serve({ trustProxy: false })
    const socket = new Socket()

    Object.defineProperty(socket, 'remoteAddress', { value: '192.0.2.44' })

    const request = Object.assign(new IncomingMessage(socket), { headers: { 'x-forwarded-for': '203.0.113.9' } })

    expect(server.app.createContext(request, new ServerResponse(request)).ip).toBe('192.0.2.44')
  })
})

describe('introspection', () => {
  const introspect = JSON.stringify({ query: '{ __schema { queryType { name } } }' })

  it('is on when the environment turns it on', async () => {
    const { server } = await serve({ introspection: true })

    expect(await (await post(server, introspect)).json()).toEqual({ data: { __schema: { queryType: { name: 'QueriesApi' } } } })
  })

  it('is off when the environment does not turn it on', async () => {
    const { server } = await serve({ introspection: false })
    const response = await post(server, introspect)

    expect(response.status).toBe(400)
    expect(await response.text()).toContain('introspection is not allowed')
  })
})

describe('refresh over HTTP', () => {
  it('answers the access token, and sets the new refresh cookie signed with the keys of the app', async () => {
    lifecycle.resolveRefreshSession.mockResolvedValue({
      adminId: ADMIN_ID,
      originalLogin: String(Date.now()),
      sessionCapDays: '1'
    })
    lifecycle.rotateSession.mockResolvedValue({ accessToken: 'new-access', refreshToken: 'new-refresh' })

    const { server } = await serve()
    const response = await post(server, REFRESH, { cookie })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ data: { refresh: { status: true, accessToken: 'new-access' } } })

    const cookies = response.headers.getSetCookie()
    const token = cookies.find((line) => line.startsWith('refresh_token='))
    const signature = cookies.find((line) => line.startsWith('refresh_token.sig='))

    expect(cookies).toHaveLength(2)
    expect(token).toMatch(/^refresh_token=new-refresh; path=\/; expires=/)
    expect(token).toMatch(/; samesite=strict; httponly$/i)
    expect(token).not.toMatch(/secure/i)
    expect(signature).toMatch(/; samesite=strict; httponly$/i)
    expect(keygrip.verify('refresh_token=new-refresh', /^refresh_token\.sig=([^;]+);/.exec(signature ?? '')?.[1] ?? '')).toBe(
      true
    )

    const expires = Date.parse(/expires=([^;]+)/i.exec(token ?? '')?.[1] ?? '')

    // what is left of the 1-day cap of the session above, not the 90 days koa-utils would give it
    expect(Math.abs(expires - (Date.now() + 24 * 60 * 60 * 1000))).toBeLessThan(60_000)
  })

  it('answers 412 with no cookie, 401 with a forged one, and touches no session either time', async () => {
    const { server } = await serve()
    const none = await post(server, REFRESH)
    const forged = await post(server, REFRESH, { cookie: cookie.replace(/sig=.*/, 'sig=forged') })

    expect(none.status).toBe(412)
    expect(forged.status).toBe(401)
    expect(lifecycle.resolveRefreshSession).not.toHaveBeenCalled()
  })

  it('answers 498 for a refused token, the same for every reason', async () => {
    const { server } = await serve()
    const answers = new Set<string>()

    for (const reason of ['missing', 'capReached', 'malformed'] as const) {
      lifecycle.resolveRefreshSession.mockRejectedValueOnce(new RefreshRefusedError(reason, FAMILY, ADMIN_ID))

      const response = await post(server, REFRESH, { cookie })

      expect(response.status).toBe(498)
      answers.add(await response.text())
    }

    expect(answers.size).toBe(1)
  })

  it('answers 409 with the retry code for the loser of a race', async () => {
    lifecycle.resolveRefreshSession.mockRejectedValue(new RefreshRaceRetryError())

    const { server } = await serve()
    const response = await post(server, REFRESH, { cookie })
    const body = (await response.json()) as { errors: { extensions: { code: string } }[] }

    expect(response.status).toBe(409)
    expect(body.errors[0]?.extensions.code).toBe('REFRESH_RACE_RETRY')
  })

  it('answers a generic 500 and reports an unexpected failure, quoting nothing', async () => {
    lifecycle.resolveRefreshSession.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.9:6379 hunter2'))

    const { server, deps } = await serve()
    const response = await post(server, REFRESH, { cookie })
    const text = await response.text()

    expect(response.status).toBe(500)
    expect(text).not.toMatch(/ECONNREFUSED|hunter2|10\.0\.0\.9/)
    expect(deps.report).toHaveBeenCalledTimes(1)
  })

  it('audits a replay with the address of the socket when the proxy is not trusted, and ignores X-Forwarded-For', async () => {
    lifecycle.resolveRefreshSession.mockRejectedValue(new RefreshRefusedError('replayed', FAMILY, ADMIN_ID, true))

    const { server, rows } = await serve({ trustProxy: false })

    await post(server, REFRESH, { cookie, 'x-forwarded-for': '198.51.100.9', 'user-agent': 'replayer/1.0' })

    expect(rows).toHaveLength(1)

    const parameters = (rows[0] as { parameters: unknown[] }).parameters

    expect(parameters).toContain(FAMILY)
    expect(parameters).toContain('replayer/1.0')
    expect(parameters.some((value) => typeof value === 'string' && /(^|:)127\.0\.0\.1$/.test(value))).toBe(true)
    expect(parameters).not.toContain('198.51.100.9')
  })

  it('audits a replay with the forwarded address when the proxy is trusted', async () => {
    lifecycle.resolveRefreshSession.mockRejectedValue(new RefreshRefusedError('replayed', FAMILY, ADMIN_ID, true))

    const { server, rows } = await serve({ trustProxy: true })

    await post(server, REFRESH, { cookie, 'x-forwarded-for': '198.51.100.9' })

    expect((rows[0] as { parameters: unknown[] }).parameters).toContain('198.51.100.9')
  })

  // S-12: only the replay that found a session left to remove is a row; the others answer the same and write nothing.
  it('answers a replay that revoked nothing exactly as one that did, and audits only the one that did', async () => {
    const replay = async (revoked: boolean) => {
      lifecycle.resolveRefreshSession.mockRejectedValue(new RefreshRefusedError('replayed', FAMILY, ADMIN_ID, revoked))

      const { server, rows } = await serve()
      const response = await post(server, REFRESH, { cookie })

      return { status: response.status, text: await response.text(), rows }
    }
    const first = await replay(true)
    const again = await replay(false)

    expect(first.status).toBe(498)
    expect(again.status).toBe(498)
    expect(again.text).toBe(first.text)
    expect(first.rows).toHaveLength(1)
    expect(again.rows).toEqual([])
  })
})

describe('the error listener of the app', () => {
  it.each([500, 501, 503, 599])('reports a %i with the fixed label', async (status) => {
    const { server, deps } = await serve()
    const error = new Error('boom')

    server.app.emit('error', error, { status })

    expect(deps.report).toHaveBeenCalledTimes(1)
    expect(deps.report).toHaveBeenCalledWith(error, 'request failed')
  })

  it.each([200, 400, 404, 413, 429, 498, 499])('does not report a %i', async (status) => {
    const { server, deps } = await serve()

    server.app.emit('error', new Error('boom'), { status })

    expect(deps.report).not.toHaveBeenCalled()
  })
})

describe('createServer', () => {
  it('leaves the app trusting no proxy by default and the keys of the app set to the Keygrip it was given', async () => {
    const { server } = await serve()

    expect(server.app.proxy).toBe(false)
    expect(server.app.keys).toBe(keygrip)
  })

  it('trusts the proxy when told to', async () => {
    const { server } = await serve({ trustProxy: true })

    expect(server.app.proxy).toBe(true)
  })
})

/**
 * `listen` on a port named beforehand. Between the probe's close and the bind the port is nobody's, and a port 0 listener of
 * another test file, or any connection of the host, may get it: then another port is asked for.
 */
async function listenOnFreePort(httpServer: Server): Promise<{ free: number; bound: number }> {
  for (let attempt = 1; ; attempt++) {
    const probe = net.createServer()

    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))

    const free = (probe.address() as net.AddressInfo).port

    await new Promise((resolve) => probe.close(resolve))

    try {
      return { free, bound: await listen(httpServer, free, '127.0.0.1') }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt === 5) {
        throw error
      }
    }
  }
}

describe('listen', () => {
  it('binds the port it is given, answers it, and leaves no error listener behind', async () => {
    const { deps } = await serve()
    const created = await createServer(deps)

    try {
      const { free, bound } = await listenOnFreePort(created.httpServer)

      expect(bound).toBe(free)
      expect(created.httpServer.listenerCount('error')).toBe(0)
    } finally {
      await created.apolloServer.stop()
    }
  })

  it('answers a port the system chose for port 0', async () => {
    const { server } = await serve()

    expect(Number(new URL(server.url).port)).toBeGreaterThan(0)
  })

  it('rejects when the port is taken, instead of raising an unhandled error', async () => {
    const taken = net.createServer()

    await new Promise<void>((resolve) => taken.listen(0, resolve))

    const port = (taken.address() as net.AddressInfo).port
    const { deps } = await serve()
    const created = await createServer(deps)

    try {
      await expect(listen(created.httpServer, port, '127.0.0.1')).rejects.toMatchObject({ code: 'EADDRINUSE' })
    } finally {
      await created.apolloServer.stop()
      await new Promise((resolve) => taken.close(resolve))
    }
  })
})
