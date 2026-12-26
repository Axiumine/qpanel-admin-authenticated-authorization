import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { loadFromInfisical } from '../../src/infisical.mts'
import type { SentryApi, startSentry } from '../../src/observability.mts'

// src/instrument.mts imported in this process, with the env files, the SDK, Infisical and the Sentry start replaced: what is left
// is the preloaded module's own wiring, over the real process handlers. `process.on` and `process.exit` are spied on, so that no
// handler of the service stays on the test's worker. test/unit/processHandlers.test.mts runs it as `yarn start` does.
const { imported, load, start, sentry } = vi.hoisted(() => ({
  imported: [] as string[],
  load: vi.fn<typeof loadFromInfisical>(),
  start: vi.fn<typeof startSentry>(),
  sentry: { flush: vi.fn<(timeout: number) => Promise<boolean>>(), captureException: vi.fn<(error: unknown) => void>() }
}))

vi.mock('@sentry/node', () => sentry)
vi.mock('../../src/loadEnv.mts', () => {
  imported.push('env files')

  return {}
})
vi.mock('../../src/infisical.mts', () => {
  imported.push('infisical')

  return { loadFromInfisical: load }
})
vi.mock('../../src/observability.mts', () => ({ startSentry: start }))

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
  load.mockReset().mockResolvedValue(undefined)
  start.mockReset()
  sentry.flush.mockReset().mockResolvedValue(true)
  sentry.captureException.mockReset()
  spy = spies()
})

afterEach(() => {
  vi.restoreAllMocks()
})

const preload = () => import('../../src/instrument.mts')

/** What the module put on the process: the events and their listeners, in order. */
const listeners = () => spy.on.mock.calls as unknown as [string, (error: unknown) => void][]

describe('instrument.mts', () => {
  it('installs the handlers, fills the environment from Infisical and only then starts Sentry', async () => {
    let filled: () => void = () => undefined

    load.mockReturnValue(
      new Promise<void>((resolve) => {
        filled = resolve
      })
    )

    const preloaded = preload()

    await vi.waitFor(
      () => {
        expect(load).toHaveBeenCalledTimes(1)
      },
      { timeout: 10_000 }
    )
    expect(imported.slice(0, 2)).toEqual(['env files', 'infisical'])
    expect(listeners().map(([event]) => event)).toEqual(['unhandledRejection', 'uncaughtException'])
    expect(start).not.toHaveBeenCalled()

    filled()
    await preloaded

    expect(load.mock.calls[0]?.[0]).toBe(process.env)
    expect(load.mock.calls[0]?.[1]).toBe(fetch)
    expect(start).toHaveBeenCalledTimes(1)
    expect(start.mock.calls[0]?.[0]).toBe(process.env)
    // The SDK itself, which here is the stand-in.
    expect((start.mock.calls[0]?.[1] as (SentryApi & { flush: unknown }) | undefined)?.flush).toBe(sentry.flush)
    expect(spy.error).not.toHaveBeenCalled()
    expect(spy.exit).not.toHaveBeenCalled()
  })

  it('prints the line that says which names Infisical set', async () => {
    load.mockImplementation((_env, _fetch, print) => {
      print('Infisical set PORT')

      return Promise.resolve()
    })

    await preload()

    expect(spy.info).toHaveBeenCalledExactlyOnceWith('Infisical set PORT')
  })

  it('says why a load failed and exits 1', async () => {
    const failure = new Error('the login was refused')

    failure.name = 'InfisicalError'
    load.mockRejectedValue(failure)

    await preload()

    expect(spy.error).toHaveBeenCalledExactlyOnceWith(
      '[fatal] the service could not start: InfisicalError: the login was refused'
    )
    expect(spy.exit).toHaveBeenCalledExactlyOnceWith(1)
  })

  it.each([
    ['unhandledRejection', 'unhandled rejection'],
    ['uncaughtException', 'uncaught exception']
  ])('ends this process on %s: one line, the event flushed, exit 1', async (event, what) => {
    const failure = new TypeError('made up')

    await preload()
    listeners().find(([name]) => name === event)?.[1](failure)

    await vi.waitFor(() => {
      expect(spy.exit).toHaveBeenCalledExactlyOnceWith(1)
    })
    expect(spy.error).toHaveBeenCalledExactlyOnceWith(`[error] ${what}: TypeError`)
    expect(sentry.captureException).toHaveBeenCalledExactlyOnceWith(failure)
    expect(sentry.flush).toHaveBeenCalledExactlyOnceWith(2000)
  })
})
