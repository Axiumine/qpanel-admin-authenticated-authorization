import { createDatabaseFromDialect } from '@thedoctorweb_agency/qpanel-common/db/createDatabase'
import {
  type DatabaseConnection,
  type Dialect,
  type Driver,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler
} from 'kysely'
import { vi } from 'vitest'

/** One statement the stand-in database was asked to run, as Kysely compiled it (after the camel-case and schema plugins). */
export interface RecordedQuery {
  sql: string
  parameters: readonly unknown[]
}

/**
 * The real query builder, with the real plugins (`createDatabaseFromDialect`: schema `qpanel`, snake_case), over a driver that runs
 * nothing: every statement is recorded and answered by `respond`. What it proves is the SQL the service sends, which is the part
 * of PostgreSQL's behaviour a unit test can own. The integration suite proves what the server does with it.
 */
export function createFakeDatabase(
  respond: (query: RecordedQuery) => Promise<unknown[]> | unknown[] = () => [],
  onDestroy: () => void = () => undefined
) {
  const queries: RecordedQuery[] = []
  const connection: DatabaseConnection = {
    executeQuery: async (compiled) => {
      const query = { sql: compiled.sql, parameters: compiled.parameters }

      queries.push(query)

      return { rows: (await respond(query)) as never[] }
    },
    streamQuery: () => {
      throw new Error('streamQuery is not used by this service')
    }
  }
  const driver: Driver = {
    init: () => Promise.resolve(),
    acquireConnection: () => Promise.resolve(connection),
    beginTransaction: () => Promise.resolve(),
    commitTransaction: () => Promise.resolve(),
    rollbackTransaction: () => Promise.resolve(),
    releaseConnection: () => Promise.resolve(),
    destroy: () => Promise.resolve()
  }
  const dialect: Dialect = {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler()
  }

  const db = createDatabaseFromDialect(dialect)
  // Kysely hands `destroy` to the driver only once a query has run, so the driver cannot tell a closed pool from one never used: the
  // spy on the instance is what says whether the service closed it.
  const realDestroy = db.destroy.bind(db)
  const destroy = vi.spyOn(db, 'destroy').mockImplementation(() => {
    onDestroy()

    return realDestroy()
  })

  return { db, queries, destroy }
}
