import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sentry = vi.hoisted(() => ({ captureException: vi.fn() }))

vi.mock('@sentry/node', () => sentry)

import { reportError } from '../../src/report.mts'

let consoleError: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  sentry.captureException.mockReset()
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  consoleError.mockRestore()
})

describe('reportError', () => {
  it('logs one line with what failed and the class of the error, and hands the whole error to Sentry', () => {
    const error = new TypeError('connect ECONNREFUSED 10.0.0.9:6379 password hunter2')

    reportError(error, 'refresh failed')

    expect(consoleError).toHaveBeenCalledTimes(1)
    expect(consoleError).toHaveBeenCalledWith('[error] refresh failed: TypeError')
    expect(sentry.captureException).toHaveBeenCalledTimes(1)
    expect(sentry.captureException).toHaveBeenCalledWith(error)
  })

  it('never prints the message of the error', () => {
    reportError(new Error('hunter2'), 'what')

    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('hunter2')
  })

  it.each([
    ['a string', 'boom'],
    ['undefined', undefined],
    ['an object', { message: 'hunter2' }]
  ])('says so when %s was thrown, and still reports it', (_label, value) => {
    reportError(value, 'shutdown failed')

    expect(consoleError).toHaveBeenCalledWith('[error] shutdown failed: a value that is not an Error was thrown')
    expect(sentry.captureException).toHaveBeenCalledWith(value)
  })
})
