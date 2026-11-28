import { ADMIN_ID } from '@thedoctorweb_agency/qpanel-common/db/schema'
import { RefreshRefusedError } from '@thedoctorweb_agency/qpanel-common/session/errors'
import { describe, expect, it, vi } from 'vitest'

import { createReadClaims } from '../../src/auth/adminClaims.mts'

/** A stand-in for the Kysely select chain that records what was asked and answers a scripted row. */
function fakeDb(row: { email: string } | undefined) {
  const calls: unknown[][] = []
  const executeTakeFirst = vi.fn(() => Promise.resolve(row))
  const where = vi.fn((...args: unknown[]) => {
    calls.push(['where', ...args])

    return { executeTakeFirst }
  })
  const select = vi.fn((...args: unknown[]) => {
    calls.push(['select', ...args])

    return { where }
  })
  const selectFrom = vi.fn((...args: unknown[]) => {
    calls.push(['selectFrom', ...args])

    return { select }
  })

  return { db: { selectFrom } as never, calls, executeTakeFirst }
}

describe('createReadClaims', () => {
  it('reads the email of the admin row by id and answers it as the only claim', async () => {
    const { db, calls } = fakeDb({ email: 'admin@example.test' })

    await expect(createReadClaims(db)(ADMIN_ID)).resolves.toEqual({ email: 'admin@example.test' })
    expect(calls).toEqual([
      ['selectFrom', 'admin'],
      ['select', 'email'],
      ['where', 'id', '=', 1]
    ])
  })

  it('refuses a session whose admin row is gone, with the answer an expired token gets', async () => {
    const { db } = fakeDb(undefined)
    const error: unknown = await createReadClaims(db)(ADMIN_ID).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(RefreshRefusedError)
    expect((error as RefreshRefusedError).reason).toBe('missing')
  })

  it.each([
    ['12', 12],
    ['123', 123],
    ['1234', 1234],
    ['0001', 1]
  ])('asks the database for the id %j, up to four digits', async (adminId, id) => {
    const { db, calls } = fakeDb({ email: 'admin@example.test' })

    await expect(createReadClaims(db)(adminId)).resolves.toEqual({ email: 'admin@example.test' })
    expect(calls).toContainEqual(['where', 'id', '=', id])
  })

  it.each(['abc', '', '1.5', 'NaN', 'Infinity', '-1', ' 1', '1 ', '1\n', '12345', '9007199254740993'])(
    'refuses the id %j as malformed, without asking the database',
    async (adminId) => {
      const { db, calls } = fakeDb({ email: 'admin@example.test' })
      const error: unknown = await createReadClaims(db)(adminId).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(RefreshRefusedError)
      expect((error as RefreshRefusedError).reason).toBe('malformed')
      expect(calls).toEqual([])
    }
  )
})
