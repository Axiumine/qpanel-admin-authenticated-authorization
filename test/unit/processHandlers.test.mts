import { type ExecException, execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  bootFailureMessage,
  createProcessDeps,
  FLUSH_TIMEOUT_MS,
  gracefulShutdown,
  listeningMessage,
  onUncaughtException,
  onUnhandledRejection,
  type ProcessDeps,
  watchUncaught
} from '../../src/processHandlers.mts'
import { reportError } from '../../src/report.mts'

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
    expect(listeningMessage('127.0.0.1', 4142, 'development')).toBe(
      'Serving http://127.0.0.1:4142/admin-authenticated-authorization for development.'
    )
  })

  it('says unknown when NODE_ENV is not set', () => {
    expect(listeningMessage('::1', 1, undefined)).toBe('Serving http://::1:1/admin-authenticated-authorization for unknown.')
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

describe('createProcessDeps', () => {
  it('exits the process it is given, reports through reportError and waits two seconds at most for a flush', async () => {
    const exit = vi.fn()
    const flush = vi.fn(() => Promise.resolve(true))
    const deps = createProcessDeps({ exit: exit as unknown as NodeJS.Process['exit'] }, { flush })

    deps.exit(1)
    await deps.flush()

    expect(FLUSH_TIMEOUT_MS).toBe(2000)
    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
    expect(flush).toHaveBeenCalledExactlyOnceWith(2000)
    expect(deps.report).toBe(reportError)
  })
})

describe('watchUncaught', () => {
  it.each([
    ['unhandledRejection', 'unhandled rejection'],
    ['uncaughtException', 'uncaught exception']
  ])('handles %s', async (event, what) => {
    const { deps, calls } = recorders()
    const emitter = new EventEmitter()
    const error = new Error('nobody caught this')

    watchUncaught(emitter, deps)
    emitter.emit(event, error, 'the second argument Node adds')
    await new Promise((resolve) => setImmediate(resolve))

    expect(calls).toEqual([`report:${what}`, 'flush', 'exit:1'])
    expect(deps.report).toHaveBeenCalledExactlyOnceWith(error, what)
  })
})

// A process of its own: `node --import ./src/instrument.mts`, as `yarn start` runs it, with a script that fails in main.mts's place
// (test/support/crashChild.mts). So what answers is Node, the service and the SDK's own handlers together. Its events go to a
// collector on the loopback, and it runs in an empty folder, where there is no env file to load.
describe('an error nothing caught, in a process of its own', () => {
  const INSTRUMENT = new URL('../../src/instrument.mts', import.meta.url).href
  const CHILD = fileURLToPath(new URL('../support/crashChild.mts', import.meta.url))
  const folder = mkdtempSync(join(tmpdir(), 'qpanel-crash-'))
  const received: string[] = []
  const collector = createServer((request, response) => {
    let body = ''

    request
      .setEncoding('utf8')
      .on('data', (chunk: string) => {
        body += chunk
      })
      .on('end', () => {
        received.push(body)
        response.end('{}')
      })
  })

  beforeAll(async () => {
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve))
  })

  afterAll(() => {
    collector.close()
    rmSync(folder, { recursive: true, force: true })
  })

  /** Runs the child, which must end badly, and answers how. */
  const run = (failure: string, env: NodeJS.ProcessEnv) =>
    promisify(execFile)(process.execPath, ['--no-deprecation', '--import', INSTRUMENT, CHILD, failure], {
      cwd: folder,
      env,
      timeout: 20_000
    }).then(
      () => {
        throw new Error('the child ended with exit 0')
      },
      (error: unknown) => {
        const { code, stdout, stderr } = error as ExecException

        return { code, stdout, stderr }
      }
    )

  it.each([
    ['rejection', 'without', 'unhandled rejection', 0],
    ['exception', 'without', 'uncaught exception', 0],
    ['load', 'without', 'uncaught exception', 0],
    ['rejection', 'with', 'unhandled rejection', 1],
    ['exception', 'with', 'uncaught exception', 1],
    ['load', 'with', 'uncaught exception', 1]
  ])('ends it with exit 1 and one line (%s, %s a DSN)', async (failure, dsn, what, events) => {
    const { port } = collector.address() as AddressInfo

    received.length = 0

    const ended = await run(failure, {
      NODE_ENV: 'test',
      ...(dsn === 'with' ? { DSN: `http://public@127.0.0.1:${String(port)}/1` } : {})
    })

    expect(ended).toEqual({ code: 1, stdout: '', stderr: `[error] ${what}: TypeError\n` })
    // The event left before the process did, and without a word of the error.
    expect(received.join('\n').split('{"type":"event"')).toHaveLength(events + 1)
    expect(received.join('\n')).not.toContain('Tr0ub4dor')
  })
})
