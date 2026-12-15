import { ADMIN_ID } from '@axiumine/qpanel-common/db/schema'
import {
  RateLimitError,
  RefreshRaceRetryError,
  type RefreshRefusal,
  RefreshRefusedError
} from '@axiumine/qpanel-common/session/errors'
import { GraphQLError } from 'graphql'
import { describe, expect, it, vi } from 'vitest'

import { failRefresh } from '../../src/graphql/errors.mts'

const FAMILY = '0b4f7b2e-8f55-4c1e-9d3a-6a1d2c7e9b10'
const ORIGIN = { ip: '203.0.113.7', userAgent: 'Mozilla/5.0' }

/** The two collaborators `failRefresh` has: an audit insert that records rows, and the reporter. */
function setup(insert: () => Promise<void> = () => Promise.resolve()) {
  const rows: unknown[] = []
  const report = vi.fn()
  const db = {
    insertInto: (table: string) => ({
      values: (row: unknown) => ({
        execute: () => {
          rows.push({ table, row })

          return insert()
        }
      })
    })
  } as never

  return { deps: { db, report }, rows, report }
}

/** Runs `failRefresh` and answers what it threw. It never returns: a resolved promise is a failed test. */
async function thrown(error: unknown, deps = setup().deps, origin = ORIGIN): Promise<GraphQLError> {
  const caught: unknown = await failRefresh(error, deps, origin).then(
    () => undefined,
    (reason: unknown) => reason
  )

  expect(caught).toBeInstanceOf(GraphQLError)

  return caught as GraphQLError
}

const statusOf = (error: GraphQLError) => (error.extensions['http'] as { status: number }).status

describe('failRefresh: what passes through', () => {
  it('rethrows a GraphQLError as it is, the cookie problems of koa-utils included, and touches nothing', async () => {
    const { deps, rows, report } = setup()
    const cookieProblem = new GraphQLError('Precondition Failed', { extensions: { http: { status: 412 }, description: 'x' } })

    expect(await thrown(cookieProblem, deps)).toBe(cookieProblem)
    expect(rows).toEqual([])
    expect(report).not.toHaveBeenCalled()
  })
})

describe('failRefresh: a rate limit and a lost race', () => {
  it('answers 429 for a rate limit, with nothing in the description', async () => {
    const { deps, rows, report } = setup()
    const error = await thrown(new RateLimitError(), deps)

    expect(statusOf(error)).toBe(429)
    expect(error.message).toBe('Too Many Requests')
    expect(error.extensions['description']).toBe('')
    expect(rows).toEqual([])
    expect(report).not.toHaveBeenCalled()
  })

  it('answers 409 with the code the SPA branches on for the loser of a multi-tab race', async () => {
    const { deps, rows, report } = setup()
    const error = await thrown(new RefreshRaceRetryError(), deps)

    expect(statusOf(error)).toBe(409)
    expect(error.message).toBe('Conflict')
    expect(error.extensions).toEqual({
      code: 'REFRESH_RACE_RETRY',
      http: { status: 409 },
      description: 'Refresh in progress, retry.'
    })
    expect(rows).toEqual([])
    expect(report).not.toHaveBeenCalled()
  })
})

describe('failRefresh: a refused refresh token', () => {
  it('audits a replay, once, as the session family, and answers 498', async () => {
    const { deps, rows, report } = setup()
    const error = await thrown(new RefreshRefusedError('replayed', FAMILY, ADMIN_ID, true), deps)

    expect(statusOf(error)).toBe(498)
    expect(rows).toEqual([
      {
        table: 'auditEvent',
        row: {
          action: 'refresh_reuse_detected',
          entityType: 'session_family',
          entityId: FAMILY,
          ip: '203.0.113.7',
          userAgent: 'Mozilla/5.0',
          detail: '{"adminId":"1"}'
        }
      }
    ])
    expect(report).not.toHaveBeenCalled()
  })

  it('audits a replay whose account is unknown, with an empty detail', async () => {
    const { deps, rows } = setup()

    await thrown(new RefreshRefusedError('replayed', FAMILY, undefined, true), deps)

    expect(rows).toHaveLength(1)
    expect((rows[0] as { row: { detail: string } }).row.detail).toBe('{}')
  })

  it.each<RefreshRefusal>(['missing', 'capReached', 'malformed'])(
    'answers 498 for %s and writes no audit row',
    async (reason) => {
      const { deps, rows, report } = setup()
      const error = await thrown(new RefreshRefusedError(reason, FAMILY, ADMIN_ID), deps)

      expect(statusOf(error)).toBe(498)
      expect(rows).toEqual([])
      expect(report).not.toHaveBeenCalled()
    }
  )

  // S-12: a consumed token can be replayed any number of times, and only the first replay finds a session left to remove.
  it('writes no audit row for a replay that removed nothing, and answers the same 498', async () => {
    const { deps, rows, report } = setup()
    const error = await thrown(new RefreshRefusedError('replayed', FAMILY, ADMIN_ID, false), deps)

    expect(statusOf(error)).toBe(498)
    expect(rows).toEqual([])
    expect(report).not.toHaveBeenCalled()
  })

  it('writes no audit row for a replay that says nothing about what it removed', async () => {
    const { deps, rows } = setup()

    await thrown(new RefreshRefusedError('replayed', FAMILY, ADMIN_ID), deps)

    expect(rows).toEqual([])
  })

  it.each<RefreshRefusal>(['missing', 'capReached', 'malformed'])(
    'writes no audit row for %s even when a lineage was revoked',
    async (reason) => {
      const { deps, rows } = setup()

      await thrown(new RefreshRefusedError(reason, FAMILY, ADMIN_ID, true), deps)

      expect(rows).toEqual([])
    }
  )

  it('writes no audit row for a replay that names no family: there is nothing to attach it to', async () => {
    const { deps, rows } = setup()
    const error = await thrown(new RefreshRefusedError('replayed', undefined, undefined, true), deps)

    expect(statusOf(error)).toBe(498)
    expect(rows).toEqual([])
  })

  it('answers the same 498, byte for byte, for every reason, so a replayer learns nothing', async () => {
    const reasons: RefreshRefusal[] = ['missing', 'replayed', 'capReached', 'malformed']
    const answers = []

    for (const reason of reasons) {
      const error = await thrown(new RefreshRefusedError(reason, FAMILY, ADMIN_ID))

      answers.push({ message: error.message, extensions: error.extensions })
    }

    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1)
    expect(answers[0]).toEqual({
      message: 'Invalid Token',
      extensions: { http: { status: 498 }, description: 'Refresh Token is expired or deleted by Admin.' }
    })
  })

  it('reports a failed audit write, with its own words, and still answers 498: the lineage is already revoked', async () => {
    const auditFailure = new Error('connection refused')
    const { deps, report } = setup(() => Promise.reject(auditFailure))
    const error = await thrown(new RefreshRefusedError('replayed', FAMILY, ADMIN_ID, true), deps)

    expect(statusOf(error)).toBe(498)
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith(auditFailure, 'refresh_reuse_detected could not be written to audit_event')
  })
})

describe('failRefresh: anything else', () => {
  it.each([
    ['an Error from a driver', new Error('connect ECONNREFUSED 10.0.0.9:6379 as qpanel_dev password hunter2')],
    ['a TypeError', new TypeError('cannot read properties of undefined')],
    ['a string', 'boom'],
    ['undefined', undefined]
  ])('reports %s and answers a generic 500 that quotes nothing', async (_label, failure) => {
    const { deps, rows, report } = setup()
    const error = await thrown(failure, deps)

    expect(statusOf(error)).toBe(500)
    expect(error.message).toBe('Internal Server Error')
    expect(error.extensions['description']).toBe('Error reported to Dev Team.')
    expect(JSON.stringify([error.message, error.extensions])).not.toMatch(/ECONNREFUSED|hunter2|undefined|boom/)
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith(failure, 'refresh failed')
    expect(rows).toEqual([])
  })
})
