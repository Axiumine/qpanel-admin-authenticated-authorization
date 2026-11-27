import { createDatabase } from '@thedoctorweb_agency/qpanel-common/db/createDatabase'

import { requireEnv } from './env.mts'

/**
 * The only PostgreSQL role the integration tests may connect as. `qpanel_test_app` is the app role of the TEST database: data access
 * only, no DDL, and no UPDATE, DELETE or TRUNCATE on `audit_event`. The check reads the user name out of the URL and never prints
 * the URL, which holds the password.
 */
const TEST_ROLE = 'qpanel_test_app'

/** The URL of the test database, after the two checks that stop a wrong variable from pointing a test run at another database. */
export function testDatabaseUrl(): string {
  const url = requireEnv('DATABASE_URL_TEST')
  const parsed = new URL(url)

  if (decodeURIComponent(parsed.username) !== TEST_ROLE) {
    throw new Error(
      `DATABASE_URL_TEST is not the ${TEST_ROLE} role: the integration tests connect as that role and as no other.`
    )
  }

  if (parsed.pathname !== '/qpanel_test') {
    throw new Error('DATABASE_URL_TEST is not the qpanel_test database: the integration tests use that database and no other.')
  }

  return url
}

/** A Kysely instance over the test database as the app role, with the plugins every qPanel service queries through. Close it with `destroy()`. */
export function openTestDatabase(applicationName = 'qpanel-admin-authenticated-authorization-test') {
  return createDatabase({ connectionString: testDatabaseUrl(), max: 3, applicationName })
}

export type TestDatabase = ReturnType<typeof openTestDatabase>
