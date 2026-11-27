import { createKeyspace } from '@thedoctorweb_agency/qpanel-common/session/keyspace'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createCheckDependencies, healthResponse } from '../../src/health.mts'
import { createFakeDatabase } from '../support/fakeDatabase.mts'

const keys = createKeyspace('qpanel_dev:test:health:')

afterEach(() => {
  vi.useRealTimers()
})

describe('createCheckDependencies', () => {
  it('asks Redis whether the Keygrip record exists, then runs select 1 on PostgreSQL, in that order', async () => {
    const order: string[] = []
    const { db, queries } = createFakeDatabase((query) => {
      order.push(`pg:${query.sql}`)

      return []
    })
    const redis = {
      exists: vi.fn((key: string) => {
        order.push(`redis:${key}`)

        return Promise.resolve(1)
      })
    }

    await expect(createCheckDependencies(redis, keys, db)()).resolves.toBeUndefined()

    expect(redis.exists).toHaveBeenCalledTimes(1)
    expect(redis.exists).toHaveBeenCalledWith(keys.keygrip())
    expect(queries).toEqual([{ sql: 'select 1', parameters: [] }])
    expect(order).toEqual([`redis:${keys.keygrip()}`, 'pg:select 1'])
  })

  it('fails, and does not touch PostgreSQL, when the Keygrip record is not in Redis', async () => {
    const { db, queries } = createFakeDatabase()
    const redis = { exists: () => Promise.resolve(0) }

    await expect(createCheckDependencies(redis, keys, db)()).rejects.toThrow('The Keygrip record is not in Redis')
    expect(queries).toEqual([])
  })

  it('fails when Redis fails', async () => {
    const { db } = createFakeDatabase()
    const redis = { exists: () => Promise.reject(new Error('cluster down')) }

    await expect(createCheckDependencies(redis, keys, db)()).rejects.toThrow('cluster down')
  })

  it('fails when PostgreSQL fails', async () => {
    const { db } = createFakeDatabase(() => Promise.reject(new Error('connection refused')))
    const redis = { exists: () => Promise.resolve(1) }

    await expect(createCheckDependencies(redis, keys, db)()).rejects.toThrow('connection refused')
  })
})

describe('healthResponse', () => {
  const now = () => new Date('2026-11-27T10:20:30.456Z')

  it('answers 200 OK with the time when the check passes', async () => {
    await expect(healthResponse(() => Promise.resolve(), now)).resolves.toEqual({
      status: 200,
      body: { status: 'OK', timestamp: '2026-11-27T10:20:30.456Z' }
    })
  })

  it('answers 503 UNAVAILABLE when the check fails, without a word about why', async () => {
    const answer = await healthResponse(() => Promise.reject(new Error('redis://user:hunter2@10.0.0.9 refused')), now)

    expect(answer).toEqual({ status: 503, body: { status: 'UNAVAILABLE', timestamp: '2026-11-27T10:20:30.456Z' } })
    expect(JSON.stringify(answer)).not.toContain('hunter2')
  })

  it('stamps the system clock when no clock is passed', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-02T03:04:05.000Z'))

    expect((await healthResponse(() => Promise.resolve())).body.timestamp).toBe('2030-01-02T03:04:05.000Z')
    expect((await healthResponse(() => Promise.reject(new Error('x')))).body.timestamp).toBe('2030-01-02T03:04:05.000Z')
  })
})
