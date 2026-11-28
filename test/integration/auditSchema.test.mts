import { randomUUID } from 'node:crypto'

import { ADMIN_ID } from '@thedoctorweb_agency/qpanel-common/db/schema'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { recordRefreshReuse } from '../../src/audit/refreshReuse.mts'
import { openTestDatabase, type TestDatabase } from '../support/postgres.mts'

/**
 * The part of the schema this service depends on, asserted against the real test database. It runs wherever the suite runs: on the
 * workstation against the database `qpanel-db-setup` migrated, and in CI against `ci/schema.sql`, which is a copy of the two tables
 * made by hand because the migrations live in a private repository the runner does not check out. A test that passes on both is what
 * keeps the copy honest: if a migration changes `audit_event` or `admin` in a way that matters here, the workstation run fails first.
 */
let db: TestDatabase

beforeAll(() => {
  db = openTestDatabase()
})

afterAll(async () => {
  await db.destroy()
})

/** One column of one table, as PostgreSQL describes it. */
const column = async (table: string, name: string) =>
  (
    await sql<{ type: string; nullable: string; hasDefault: boolean }>`
      SELECT udt_name AS type, is_nullable AS nullable, (column_default IS NOT NULL OR is_identity = 'YES') AS "hasDefault"
      FROM information_schema.columns
      WHERE table_schema = 'qpanel' AND table_name = ${table} AND column_name = ${name}
    `.execute(db)
  ).rows[0]

const privilege = async (table: string, kind: string) =>
  (
    await sql<{ allowed: boolean }>`SELECT has_table_privilege(current_user, ${`qpanel.${table}`}, ${kind}) AS allowed`.execute(
      db
    )
  ).rows[0]?.allowed

describe('who the tests are connected as', () => {
  it('is the app role of the test database, which owns nothing', async () => {
    const { rows } = await sql<{
      user: string
      database: string
    }>`SELECT current_user AS user, current_database() AS database`.execute(db)

    expect(rows[0]).toEqual({ user: 'qpanel_test_app', database: 'qpanel_test' })
  })
})

describe('audit_event, as this service writes it', () => {
  it.each([
    ['action', 'text', 'NO'],
    ['entity_type', 'text', 'YES'],
    ['entity_id', 'text', 'YES'],
    ['ip', 'inet', 'YES'],
    ['user_agent', 'text', 'YES'],
    ['detail', 'jsonb', 'NO']
  ])('has the column %s as %s, nullable %s', async (name, type, nullable) => {
    expect(await column('audit_event', name)).toMatchObject({ type, nullable })
  })

  it('fills the id and the time itself, so the service never sends them', async () => {
    expect(await column('audit_event', 'id')).toMatchObject({ type: 'int8', hasDefault: true })
    expect(await column('audit_event', 'occurred_at')).toMatchObject({ type: 'timestamptz', nullable: 'NO', hasDefault: true })
  })

  it('lets the app role INSERT and SELECT, and refuses it UPDATE, DELETE and TRUNCATE: the log is append-only', async () => {
    expect(await privilege('audit_event', 'INSERT')).toBe(true)
    expect(await privilege('audit_event', 'SELECT')).toBe(true)
    expect(await privilege('audit_event', 'UPDATE')).toBe(false)
    expect(await privilege('audit_event', 'DELETE')).toBe(false)
    expect(await privilege('audit_event', 'TRUNCATE')).toBe(false)
  })

  it('refuses the statements for real, with SQLSTATE 42501', async () => {
    for (const statement of [
      sql`UPDATE qpanel.audit_event SET action = 'x' WHERE false`,
      sql`DELETE FROM qpanel.audit_event WHERE false`,
      sql`TRUNCATE qpanel.audit_event`
    ]) {
      const error: unknown = await statement.execute(db).catch((caught: unknown) => caught)

      expect((error as { code?: string }).code).toBe('42501')
    }
  })
})

describe('recordRefreshReuse, against the real table', () => {
  it('stores what it is given, with the address as an inet and the detail as an object', async () => {
    const familyId = randomUUID()

    await recordRefreshReuse(db, { familyId, adminId: ADMIN_ID }, { ip: '2001:db8::7', userAgent: 'agent/1' })

    const rows = await db.selectFrom('auditEvent').selectAll().where('entityId', '=', familyId).execute()

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      action: 'refresh_reuse_detected',
      entityType: 'session_family',
      entityId: familyId,
      ip: '2001:db8::7',
      userAgent: 'agent/1',
      detail: { adminId: ADMIN_ID }
    })
    expect(Number(rows[0]?.id)).toBeGreaterThan(0)
    expect(rows[0]?.occurredAt).toBeInstanceOf(Date)
  })

  it('stores an IPv4 address and an empty detail', async () => {
    const familyId = randomUUID()

    await recordRefreshReuse(db, { familyId, adminId: undefined }, { ip: '203.0.113.9', userAgent: undefined })

    const [row] = await db.selectFrom('auditEvent').selectAll().where('entityId', '=', familyId).execute()

    expect(row).toMatchObject({ ip: '203.0.113.9', userAgent: null, detail: {} })
  })

  it('stores NULL, and still writes the event, when there is no usable address', async () => {
    const familyId = randomUUID()

    await recordRefreshReuse(db, { familyId, adminId: ADMIN_ID }, { ip: '', userAgent: 'agent/2' })

    const [row] = await db.selectFrom('auditEvent').selectAll().where('entityId', '=', familyId).execute()

    expect(row?.ip).toBeNull()
  })

  it('cuts a user agent of any length to what the column is for', async () => {
    const familyId = randomUUID()

    await recordRefreshReuse(db, { familyId, adminId: ADMIN_ID }, { ip: '', userAgent: 'x'.repeat(100_000) })

    const [row] = await db.selectFrom('auditEvent').selectAll().where('entityId', '=', familyId).execute()

    expect(row?.userAgent).toHaveLength(512)
  })
})

describe('admin, as this service reads it', () => {
  it('has an id and an email, and the app role can SELECT it', async () => {
    expect(await column('admin', 'id')).toMatchObject({ type: 'int2', nullable: 'NO' })
    expect(await column('admin', 'email')).toMatchObject({ type: 'citext', nullable: 'NO' })
    expect(await privilege('admin', 'SELECT')).toBe(true)
  })

  it('cannot hold a second row: the singleton constraint is what makes id 1 the only account', async () => {
    const { rows } = await sql<{ definition: string }>`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid = 'qpanel.admin'::regclass AND contype = 'c'
    `.execute(db)

    expect(rows.map((row) => row.definition)).toContain('CHECK ((id = 1))')
  })
})
