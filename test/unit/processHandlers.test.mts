import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  bootFailureMessage,
  gracefulShutdown,
  listeningMessage,
  onUncaughtException,
  onUnhandledRejection,
  type ProcessDeps
} from '../../src/processHandlers.mts'

let info: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
})

afterEach(() => {
  info.mockRestore()
})

/** The recorders a test passes for the process: `calls` is the order in which they were reached. */
function recorders() {
  const calls: string[] = []
  const deps: ProcessDeps = {
    exit: vi.fn((code: number) => {
      calls.push(`exit:${String(code)}`)
    }),
    report: vi.fn((_error: unknown, what: string) => {
      calls.push(`report:${what}`)
    }),
    flush: vi.fn(() => {
      calls.push('flush')

      return Promise.resolve(true)
    })
  }

  return { deps, calls }
}

describe('listeningMessage', () => {
  it('says which port and endpoint are served, for which environment', () => {
    expect(listeningMessage(4142, 'development')).toBe(
      'Serving http://*:4142/admin-authenticated-authorization for development.'
    )
  })

  it('says unknown when NODE_ENV is not set', () => {
    expect(listeningMessage(1, undefined)).toBe('Serving http://*:1/admin-authenticated-authorization for unknown.')
  })
})

describe('bootFailureMessage', () => {
  it('names the class and the message of an Error, which carry variable names and never values', () => {
    const error = new Error('Missing required environment variables: PORT')

    error.name = 'ConfigError'

    expect(bootFailureMessage(error)).toBe(
      '[fatal] the service could not start: ConfigError: Missing required environment variables: PORT'
    )
  })

  it('says so when what was thrown is not an Error', () => {
    expect(bootFailureMessage('boom')).toBe('[fatal] the service could not start: a value that is not an Error was thrown')
  })
})

describe('gracefulShutdown', () => {
  it('stops the service, flushes, then exits 0, and says which signal it got', async () => {
    const { deps, calls } = recorders()
    const service = {
      stop: vi.fn(() => {
        calls.push('stop')

        return Promise.resolve()
      })
    }

    await gracefulShutdown('SIGTERM', service, deps)

    expect(info).toHaveBeenCalledWith('SIGTERM received, shutting down gracefully...')
    expect(calls).toEqual(['stop', 'flush', 'exit:0'])
    expect(deps.report).not.toHaveBeenCalled()
  })

  it('reports a failed stop, flushes and exits 1, once', async () => {
    const { deps, calls } = recorders()
    const failure = new Error('redis refused to close')

    await gracefulShutdown('SIGINT', { stop: () => Promise.reject(failure) }, deps)

    expect(info).toHaveBeenCalledWith('SIGINT received, shutting down gracefully...')
    expect(calls).toEqual(['report:shutdown failed', 'flush', 'exit:1'])
    expect(deps.report).toHaveBeenCalledWith(failure, 'shutdown failed')
    expect(deps.exit).toHaveBeenCalledTimes(1)
  })
})

describe('onUnhandledRejection and onUncaughtException', () => {
  it('reports a rejection nobody handled, flushes, and exits 1, in that order', async () => {
    const { deps, calls } = recorders()
    const reason = new Error('nobody caught this')

    await onUnhandledRejection(reason, deps)

    expect(calls).toEqual(['report:unhandled rejection', 'flush', 'exit:1'])
    expect(deps.report).toHaveBeenCalledWith(reason, 'unhandled rejection')
  })

  it('reports an exception nobody caught, flushes, and exits 1, in that order', async () => {
    const { deps, calls } = recorders()
    const error = new Error('nobody caught this either')

    await onUncaughtException(error, deps)

    expect(calls).toEqual(['report:uncaught exception', 'flush', 'exit:1'])
    expect(deps.report).toHaveBeenCalledWith(error, 'uncaught exception')
  })
})
