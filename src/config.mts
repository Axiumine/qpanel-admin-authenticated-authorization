/** The name of this service in logs and in `pg_stat_activity.application_name`: the repository name, spelled out. */
export const SERVICE_NAME = 'qpanel-admin-authenticated-authorization'

/** Where it listens when `HOST` says nothing: only this machine, which is where nginx runs. */
export const DEFAULT_HOST = '127.0.0.1'

/** The path of the one GraphQL endpoint. The edge (nginx, Phase 11) routes `/admin-authenticated-authorization` here. */
export const ENDPOINT = '/admin-authenticated-authorization'

/**
 * Every variable the service refuses to boot without. `DSN` (Sentry) is deliberately not in the list: error reporting is
 * optional, and a missing telemetry credential must never stop the service from serving. Their names are the ones
 * `@axiumine/koa-utils`' Redis client reads, so they are fixed.
 */
export const REQUIRED_ENV_VARS = [
  'PORT',
  'KEYGRIP_KEK',
  'REDIS_IS_CLUSTER',
  'REDIS_DB1_HOST',
  'REDIS_DB1_PORT',
  'REDIS_DB2_HOST',
  'REDIS_DB2_PORT',
  'REDIS_DB3_HOST',
  'REDIS_DB3_PORT',
  'REDIS_USERNAME',
  'REDIS_PASSWORD',
  'REDIS_KEY',
  'SESSION_SIGNING_KEY',
  'DATABASE_URL'
] as const

/** What the service reads from its environment, once, at boot. */
export interface Config {
  /** The TCP port. `0` asks the system for a free one (the integration tests). */
  readonly port: number
  /** The address to listen on: `HOST`, loopback when it is empty. nginx, on the same host, is what reaches this service. */
  readonly host: string
  /** `KEYGRIP_KEK` as the environment holds it (base64); `readKek` in qpanel-common is the one place that decodes it. */
  readonly keygripKek: string
  /** `SESSION_SIGNING_KEY`: base64 of 32 bytes, the key that signs the sessions this service rotates (ADR-053). ⚠️ A secret. */
  readonly sessionSigningKey: string
  /** `SESSION_VERIFY_KEY`, when the environment holds it: the public key the readers are given. Checked against the signing key at boot. */
  readonly sessionVerifyKey: string | undefined
  /** `REDIS_KEY`: `qpanel_<env>:`, validated by `createKeyspace`. */
  readonly redisKey: string
  /** `DATABASE_URL`: the `qpanel_<env>_app` role, never a migrator. Never logged, never in an error. */
  readonly databaseUrl: string
  readonly nodeEnv: string | undefined
  /** `NODE_ENV` is `development` or `test`: introspection on. Any other value, or none, and it is off. */
  readonly introspection: boolean
  /** `TRUST_PROXY=1` reads the client address from `X-Forwarded-For`: only behind a proxy that sets it (nginx, Phase 11). */
  readonly trustProxy: boolean
}

/**
 * Thrown for a missing or malformed variable. ⚠️ The message names variables and never quotes a value: what is in it
 * reaches the boot log.
 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

/**
 * Reads and checks the environment. Names only in every message, all the missing ones at once, so one boot attempt tells the
 * operator everything to fix.
 */
export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const missing = REQUIRED_ENV_VARS.filter((name) => (env[name] ?? '') === '')

  if (missing.length > 0) {
    throw new ConfigError(`Missing required environment variables: ${missing.join(', ')}`)
  }

  // `readConfig` has checked every name above, so each read below is a string: the casts say so. Digits only: `Number(' ')` is 0
  // and `Number('1e3')` is 1000, and a port that reads one way to an operator and another to the process is a misconfiguration.
  const port = env['PORT'] as string

  if (!/^\d+$/.test(port) || Number(port) > 65_535) {
    throw new ConfigError('PORT must be an integer from 0 to 65535')
  }

  if (env['REDIS_IS_CLUSTER'] !== '1') {
    throw new ConfigError('REDIS_IS_CLUSTER must be 1: qPanel runs on a Redis cluster')
  }

  return {
    port: Number(port),
    host: env['HOST'] === undefined || env['HOST'] === '' ? DEFAULT_HOST : env['HOST'],
    keygripKek: env['KEYGRIP_KEK'] as string,
    sessionSigningKey: env['SESSION_SIGNING_KEY'] as string,
    sessionVerifyKey:
      env['SESSION_VERIFY_KEY'] === undefined || env['SESSION_VERIFY_KEY'] === '' ? undefined : env['SESSION_VERIFY_KEY'],
    redisKey: env['REDIS_KEY'] as string,
    databaseUrl: env['DATABASE_URL'] as string,
    nodeEnv: env['NODE_ENV'],
    introspection: env['NODE_ENV'] === 'development' || env['NODE_ENV'] === 'test',
    trustProxy: env['TRUST_PROXY'] === '1'
  }
}
