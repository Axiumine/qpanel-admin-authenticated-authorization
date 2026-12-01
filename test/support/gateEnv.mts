// What this suite needs and neither the shell nor an env file holds comes from Infisical (parent ADR-041). The vitest
// configs and stryker.config.mjs import this file, so it runs once, in the process that starts the workers.
import { fillGateEnv } from '../../.githooks/gate-env.mjs'

await fillGateEnv({
  tree: process.cwd(),
  env: process.env,
  names: [
    'DATABASE_URL_TEST',
    'REDIS_IS_CLUSTER',
    'REDIS_DB1_HOST',
    'REDIS_DB1_PORT',
    'REDIS_DB2_HOST',
    'REDIS_DB2_PORT',
    'REDIS_DB3_HOST',
    'REDIS_DB3_PORT',
    'REDIS_USERNAME',
    'REDIS_PASSWORD',
    'REDIS_KEY'
  ]
})
