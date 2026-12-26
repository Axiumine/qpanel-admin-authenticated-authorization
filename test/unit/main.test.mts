import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RunningService } from '../../src/start.mts'

// src/main.mts imported in this process, with the env files, the SDK and `start` replaced: what is left is the entry point's own
// wiring. A process of its own would add nothing to the coverage report. `process.on` and `process.exit` are spied on, so that no
// handler of the service stays on the test's worker.
const { imported, start, sentry } = vi.hoisted(() => ({
  imported: [] as string[],
  start: vi.fn<() => Promise<RunningService>>(),
  sentry: { flush: vi.fn<(timeout: number) => Promise<boolean>>(), captureException: vi.fn<(error: unknown) => void>() }
}))

vi.mock('@sentry/node', () => sentry)
vi.mock('../../src/loadEnv.mts', () => {
  imported.push('env files')

  return {}
})
vi.mock('../../src/start.mts', () => {
  imported.push('service')

  return { start }
})

function spies() {
  return {
    info: vi.spyOn(console, 'info').mockImplementation(() => undefined),
    error: vi.spyOn(console, 'error').mockImplementation(() => undefined),
    exit: vi.spyOn(process, 'exit').mockImplementation(() => undefined as never),
    on: vi.spyOn(process, 'on').mockReturnValue(process)
  }
}

let spy: ReturnType<typeof spies>

beforeEach(() => {
  vi.resetModules()
  start.mockReset()
  sentry.flush.mockReset().mockResolvedValue(true)
  sentry.captureException.mockReset()
  spy = spies()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const boot = () => import('../../src/main.mts')

/** What the entry point put on the process: the events and their listeners, in order. */
const listeners = () => spy.on.mock.calls as unknown as [string, () => void][]

const service = () => ({ host: '127.0.0.1', port: 4142, stop: vi.fn(() => Promise.resolve()) })

describe('main.mts', () => {
  it('starts the service once, says where it listens and waits for the two signals', async () => {
    vi.stubEnv('NODE_ENV', 'staging')
    start.mockResolvedValue(service())

    await boot()

    // koa-utils builds its Redis client from the environment as it is imported: the env files come first.
    expect(imported.slice(0, 2)).toEqual(['env files', 'service'])
    expect(start).toHaveBeenCalledExactlyOnceWith()
    expect(spy.info).toHaveBeenCalledExactlyOnceWith(
      'Serving http://127.0.0.1:4142/admin-authenticated-authorization for staging.'
    )
    expect(listeners().map(([event]) => event)).toEqual(['SIGTERM', 'SIGINT'])
    expect(spy.error).not.toHaveBeenCalled()
    expect(spy.exit).not.toHaveBeenCalled()
  })

  it.each(['SIGTERM', 'SIGINT'])('stops the service, flushes and exits 0 on %s', async (signal) => {
    const running = service()

    start.mockResolvedValue(running)
    await boot()

    expect(running.stop).not.toHaveBeenCalled()

    listeners().find(([event]) => event === signal)?.[1]()

    await vi.waitFor(() => {
      expect(spy.exit).toHaveBeenCalledExactlyOnceWith(0)
    })
    expect(spy.info).toHaveBeenLastCalledWith(`${signal} received, shutting down gracefully...`)
    expect(running.stop).toHaveBeenCalledTimes(1)
    expect(sentry.flush).toHaveBeenCalledExactlyOnceWith(2000)
  })

  it('says why a boot failed, hands the error to Sentry and exits 1 only once it has left', async () => {
    const failure = new Error('Missing required environment variables: PORT')
    let flushed: (value: boolean) => void = () => undefined

    sentry.flush.mockReturnValue(
      new Promise((resolve) => {
        flushed = resolve
      })
    )
    start.mockRejectedValue(failure)

    const booted = boot()

    await vi.waitFor(
      () => {
        expect(sentry.flush).toHaveBeenCalledExactlyOnceWith(2000)
      },
      { timeout: 10_000 }
    )
    expect(spy.exit).not.toHaveBeenCalled()

    flushed(true)
    await booted

    expect(spy.error).toHaveBeenCalledExactlyOnceWith(
      '[fatal] the service could not start: Error: Missing required environment variables: PORT'
    )
    expect(sentry.captureException).toHaveBeenCalledExactlyOnceWith(failure)
    expect(spy.exit).toHaveBeenCalledExactlyOnceWith(1)
    expect(spy.info).not.toHaveBeenCalled()
    expect(listeners()).toEqual([])
  })
})
