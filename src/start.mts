import { redisClient, RedisConnect, RedisDisconnect } from '@axiumine/koa-utils/dataSources/Redis'
import { createDatabase } from '@axiumine/qpanel-common/db/createDatabase'
import { KEYGRIP_ALGORITHM, readKek, readKeygrip } from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import type { SessionStore } from '@axiumine/qpanel-common/session/sessionData'
import { createSessionSigner, sessionVerifyKeyOf } from '@axiumine/qpanel-common/session/sessionSignature'
import Keygrip from 'keygrip'
import { sql } from 'kysely'

import { createReadClaims } from './auth/adminClaims.mts'
import { readConfig, SERVICE_NAME } from './config.mts'
import { cachedCheck, createCheckDependencies, type ExistsStore, HEALTH_CACHE_MS } from './health.mts'
import { type Report, reportError } from './report.mts'
import { createServer, listen } from './server.mts'

/** The pool is for one audit insert and the health probe: three connections are plenty, and the app role's limit is shared by every service. */
export const DB_POOL_SIZE = 3

export interface RunningService {
  /** The address it is bound to: `HOST`, or loopback. */
  host: string
  /** The port actually bound. */
  port: number
  /** Drains Apollo and the HTTP server, then closes PostgreSQL and Redis. Resolves when nothing is left open. */
  stop(): Promise<void>
}

/** Binds the port. When that fails (it is taken, say) the HTTP server exists and is stopped before the error goes on. */
async function listenOrStop(server: Awaited<ReturnType<typeof createServer>>, port: number, host: string): Promise<number> {
  try {
    return await listen(server.httpServer, port, host)
  } catch (error) {
    await Promise.allSettled([server.apolloServer.stop()])

    throw error
  }
}

/**
 * Boots the service: reads the configuration, connects Redis and PostgreSQL, unwraps the Keygrip key set and listens.
 *
 * - **Everything that can be refused without I/O is refused first**: a missing variable, a `REDIS_KEY` of the wrong shape, a
 *   `KEYGRIP_KEK` that is not 32 bytes. The messages name variables, never values.
 * - **A service that cannot read the Keygrip record does not start.** Signing cookies with keys no sibling service can verify
 *   (or verifying with none) is the failure the shared record exists to end, so `readKeygrip` throwing is a failed boot.
 * - PostgreSQL is probed once, so that a wrong `DATABASE_URL` fails here and not on the first reuse it has to audit.
 * - On any failure after something was opened, everything is closed again before the error is rethrown.
 *
 * `report` is injected for the tests; the entry point never passes it.
 */
export async function start(env: NodeJS.ProcessEnv = process.env, report: Report = reportError): Promise<RunningService> {
  const config = readConfig(env)
  // S-01, ADR-053: the readers (resource, logout) are given the public key of this signing key. A writer that finds one set and wrong stops here,
  // loudly, instead of signing sessions that no reader would accept.
  if (config.sessionVerifyKey !== undefined && config.sessionVerifyKey !== sessionVerifyKeyOf(config.sessionSigningKey)) {
    throw new Error(
      'SESSION_VERIFY_KEY is not the public key of SESSION_SIGNING_KEY: carry the new one to the resource and logout services.'
    )
  }
  const keys = createKeyspace(config.redisKey, createSessionSigner(config.sessionSigningKey))
  const kek = readKek(config.keygripKek)
  // koa-utils' client is a cluster client over `REDIS_DB1..3_*`; one command, one key, whatever the helper is.
  const redis = redisClient as unknown as SessionStore & ExistsStore & Parameters<typeof readKeygrip>[0]
  const db = createDatabase({
    connectionString: config.databaseUrl,
    max: DB_POOL_SIZE,
    applicationName: SERVICE_NAME,
    onPoolError: (error) => report(error, 'idle PostgreSQL client')
  })

  try {
    await RedisConnect()

    // TODO(common): the key set is read once, here, so a Keygrip rotation reaches this service at its next restart. A reload on a
    // timer or on a version bump belongs with the helpers that read the record. A later qpanel-common.
    const record = await readKeygrip(redis, keys, kek)

    await sql`select 1`.execute(db)

    const server = await createServer({
      redis,
      keys,
      keygrip: new Keygrip(
        record.keys.map((key) => key.material),
        KEYGRIP_ALGORITHM
      ),
      readClaims: createReadClaims(db),
      db,
      report,
      checkDependencies: cachedCheck(createCheckDependencies(redis, keys, db), HEALTH_CACHE_MS),
      introspection: config.introspection,
      trustProxy: config.trustProxy
    })

    const port = await listenOrStop(server, config.port, config.host)

    return {
      host: config.host,
      port,
      stop: async () => {
        await server.apolloServer.stop()
        await db.destroy()
        await RedisDisconnect()
      }
    }
  } catch (error) {
    // Best effort, all of them: the failure that matters is the one being rethrown.
    await Promise.allSettled([db.destroy(), RedisDisconnect()])

    throw error
  }
}
