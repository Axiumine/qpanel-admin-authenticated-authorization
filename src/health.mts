import type { Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import type { Keyspace } from '@thedoctorweb_agency/qpanel-common/session/keyspace'
import { type Kysely, sql } from 'kysely'

/** Rejects when a datastore this service needs does not answer. Resolves with nothing: the caller learns healthy or not. */
export type CheckDependencies = () => Promise<void>

/** The one Redis command the probe issues. */
export interface ExistsStore {
  exists(key: string): Promise<number>
}

/**
 * The probe behind `/health`: one keyed read on the Redis cluster and `select 1` on PostgreSQL.
 *
 * The Redis read is of the Keygrip record, the key every service of the namespace needs: it goes through the same ACL and
 * the same cluster slot map as a session read, and a probe that said "healthy" while the record is gone would say so about a
 * service that can no longer verify a cookie. The record is the one key with no TTL, so it is there for as long as the
 * namespace is seeded.
 */
export function createCheckDependencies(
  redis: ExistsStore,
  keys: Pick<Keyspace, 'keygrip'>,
  db: Kysely<Database>
): CheckDependencies {
  return async () => {
    if ((await redis.exists(keys.keygrip())) !== 1) throw new Error('The Keygrip record is not in Redis')

    await sql`select 1`.execute(db)
  }
}

/** The body of `/health`: a status and the time, and never a word about which dependency failed. */
export async function healthResponse(
  check: CheckDependencies,
  now: () => Date = () => new Date()
): Promise<{ status: 200 | 503; body: { status: 'OK' | 'UNAVAILABLE'; timestamp: string } }> {
  try {
    await check()

    return { status: 200, body: { status: 'OK', timestamp: now().toISOString() } }
  } catch {
    return { status: 503, body: { status: 'UNAVAILABLE', timestamp: now().toISOString() } }
  }
}
