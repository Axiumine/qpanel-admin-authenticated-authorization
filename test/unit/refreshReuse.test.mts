import { ADMIN_ID } from '@thedoctorweb_agency/qpanel-common/db/schema'
import { describe, expect, it, vi } from 'vitest'

import { MAX_USER_AGENT_LENGTH, recordRefreshReuse, REFRESH_REUSE_ACTION } from '../../src/audit/refreshReuse.mts'

const FAMILY = '0b4f7b2e-8f55-4c1e-9d3a-6a1d2c7e9b10'

/** A stand-in for `insertInto(...).values(...).execute()` that records the table and the one row it was given. */
function fakeDb() {
  const rows: unknown[] = []
  const tables: unknown[] = []
  const execute = vi.fn(() => Promise.resolve())
  const values = vi.fn((row: unknown) => {
    rows.push(row)

    return { execute }
  })
  const insertInto = vi.fn((table: unknown) => {
    tables.push(table)

    return { values }
  })

  return { db: { insertInto } as never, rows, tables, execute }
}

describe('constants', () => {
  it('names the audit action the root docs list, and caps the user agent', () => {
    expect(REFRESH_REUSE_ACTION).toBe('refresh_reuse_detected')
    expect(MAX_USER_AGENT_LENGTH).toBe(512)
  })
})

describe('recordRefreshReuse', () => {
  it('inserts one row into audit_event, about the session family, with the account id and nothing that names a token', async () => {
    const { db, rows, tables, execute } = fakeDb()

    await recordRefreshReuse(db, { familyId: FAMILY, adminId: ADMIN_ID }, { ip: '203.0.113.7', userAgent: 'Mozilla/5.0' })

    expect(tables).toEqual(['auditEvent'])
    expect(rows).toEqual([
      {
        action: 'refresh_reuse_detected',
        entityType: 'session_family',
        entityId: FAMILY,
        ip: '203.0.113.7',
        userAgent: 'Mozilla/5.0',
        detail: '{"adminId":"1"}'
      }
    ])
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('writes an empty object as the detail when the account is not known', async () => {
    const { db, rows } = fakeDb()

    await recordRefreshReuse(db, { familyId: FAMILY, adminId: undefined }, { ip: '', userAgent: undefined })

    expect(rows).toEqual([
      {
        action: 'refresh_reuse_detected',
        entityType: 'session_family',
        entityId: FAMILY,
        ip: null,
        userAgent: null,
        detail: '{}'
      }
    ])
  })

  it.each([
    ['an IPv4 address', '198.51.100.20'],
    ['an IPv6 address', '2001:db8::1'],
    ['an IPv4-mapped IPv6 address', '::ffff:198.51.100.20']
  ])('stores %s as it is', async (_label, ip) => {
    const { db, rows } = fakeDb()

    await recordRefreshReuse(db, { familyId: FAMILY, adminId: ADMIN_ID }, { ip, userAgent: undefined })

    expect(rows[0]).toMatchObject({ ip })
  })

  it.each([
    ['an empty address, which is what Koa answers when the socket is gone', ''],
    ['a hostname', 'example.test'],
    ['an address with a port', '198.51.100.20:443'],
    ['a list, as an unparsed forwarding header would be', '198.51.100.20, 203.0.113.7'],
    ['an address with a trailing space', '198.51.100.20 '],
    ['text', "'; drop table audit_event; --"]
  ])('stores NULL for %s, because the inet column would refuse it and the event would be lost', async (_label, ip) => {
    const { db, rows } = fakeDb()

    await recordRefreshReuse(db, { familyId: FAMILY, adminId: ADMIN_ID }, { ip, userAgent: undefined })

    expect(rows[0]).toMatchObject({ ip: null })
  })

  it('keeps a user agent of exactly the limit and cuts a longer one to it', async () => {
    const exact = 'a'.repeat(MAX_USER_AGENT_LENGTH)
    const { db, rows } = fakeDb()

    await recordRefreshReuse(db, { familyId: FAMILY, adminId: ADMIN_ID }, { ip: '', userAgent: exact })
    await recordRefreshReuse(db, { familyId: FAMILY, adminId: ADMIN_ID }, { ip: '', userAgent: `${exact}b` })
    await recordRefreshReuse(db, { familyId: FAMILY, adminId: ADMIN_ID }, { ip: '', userAgent: 'b'.repeat(5000) })

    expect(rows.map((row) => (row as { userAgent: string }).userAgent)).toEqual([
      exact,
      exact,
      'b'.repeat(MAX_USER_AGENT_LENGTH)
    ])
  })

  it('stores an empty user agent as an empty string and an absent one as NULL', async () => {
    const { db, rows } = fakeDb()

    await recordRefreshReuse(db, { familyId: FAMILY, adminId: ADMIN_ID }, { ip: '', userAgent: '' })

    expect(rows[0]).toMatchObject({ userAgent: '' })
  })

  it('lets a failure of the insert reach the caller, which decides what to do with it', async () => {
    const failing = {
      insertInto: () => ({ values: () => ({ execute: () => Promise.reject(new Error('the database is down')) }) })
    } as never

    await expect(
      recordRefreshReuse(failing, { familyId: FAMILY, adminId: ADMIN_ID }, { ip: '', userAgent: undefined })
    ).rejects.toThrow('the database is down')
  })
})
