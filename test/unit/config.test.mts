import { afterEach, describe, expect, it, vi } from 'vitest'

import { type Config, ConfigError, ENDPOINT, readConfig, REQUIRED_ENV_VARS, SERVICE_NAME } from '../../src/config.mts'

// Made-up values: this suite never reads the real environment (readConfig takes the environment as an argument).
const valid = (): NodeJS.ProcessEnv => ({
  PORT: '4142',
  KEYGRIP_KEK: 'test-kek-the-config-never-decodes',
  REDIS_IS_CLUSTER: '1',
  REDIS_DB1_HOST: 'h1',
  REDIS_DB1_PORT: '6379',
  REDIS_DB2_HOST: 'h2',
  REDIS_DB2_PORT: '6379',
  REDIS_DB3_HOST: 'h3',
  REDIS_DB3_PORT: '6379',
  REDIS_USERNAME: 'qpanel_dev',
  REDIS_PASSWORD: 'a-password',
  REDIS_KEY: 'qpanel_dev:',
  DATABASE_URL: 'postgres://u:p@host:5432/db',
  NODE_ENV: 'development'
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('constants', () => {
  it('names the service and its one endpoint', () => {
    expect(SERVICE_NAME).toBe('qpanel-admin-authenticated-authorization')
    expect(ENDPOINT).toBe('/admin-authenticated-authorization')
  })

  it('requires every name the Redis client and the datastores need, and not the optional ones', () => {
    expect([...REQUIRED_ENV_VARS].sort()).toEqual(
      [
        'DATABASE_URL',
        'KEYGRIP_KEK',
        'PORT',
        'REDIS_DB1_HOST',
        'REDIS_DB1_PORT',
        'REDIS_DB2_HOST',
        'REDIS_DB2_PORT',
        'REDIS_DB3_HOST',
        'REDIS_DB3_PORT',
        'REDIS_IS_CLUSTER',
        'REDIS_KEY',
        'REDIS_PASSWORD',
        'REDIS_USERNAME'
      ].sort()
    )
  })
})

describe('readConfig', () => {
  it('reads a complete environment into the configuration', () => {
    const expected: Config = {
      port: 4142,
      keygripKek: 'test-kek-the-config-never-decodes',
      redisKey: 'qpanel_dev:',
      databaseUrl: 'postgres://u:p@host:5432/db',
      nodeEnv: 'development',
      trustProxy: false
    }

    expect(readConfig(valid())).toEqual(expected)
  })

  it('reads process.env when it is given no environment', () => {
    for (const [name, value] of Object.entries(valid())) vi.stubEnv(name, value)

    expect(readConfig().port).toBe(4142)
  })

  it('leaves nodeEnv undefined when NODE_ENV is not set', () => {
    const env = valid()

    delete env['NODE_ENV']

    expect(readConfig(env).nodeEnv).toBeUndefined()
  })

  it('trusts the proxy only for the exact value 1', () => {
    expect(readConfig({ ...valid(), TRUST_PROXY: '1' }).trustProxy).toBe(true)
    expect(readConfig({ ...valid(), TRUST_PROXY: 'true' }).trustProxy).toBe(false)
    expect(readConfig({ ...valid(), TRUST_PROXY: '0' }).trustProxy).toBe(false)
    expect(readConfig({ ...valid(), TRUST_PROXY: '' }).trustProxy).toBe(false)
  })

  it('lists every missing or empty name at once, in order, and never a value', () => {
    const env = valid()

    delete env['PORT']
    env['REDIS_PASSWORD'] = ''
    env['DATABASE_URL'] = ''

    let error: unknown

    try {
      readConfig(env)
    } catch (caught) {
      error = caught
    }

    expect(error).toBeInstanceOf(ConfigError)
    expect((error as ConfigError).name).toBe('ConfigError')
    expect((error as ConfigError).message).toBe('Missing required environment variables: PORT, REDIS_PASSWORD, DATABASE_URL')
  })

  it.each(['abc', '-1', '65536', '1.5', '4142x', 'x4142', ' ', '1e3', '0x10', '99999999'])('refuses the port %j', (port) => {
    expect(() => readConfig({ ...valid(), PORT: port })).toThrow(new ConfigError('PORT must be an integer from 0 to 65535'))
  })

  it.each(['0', '1', '65535'])('accepts the port %j', (port) => {
    expect(readConfig({ ...valid(), PORT: port }).port).toBe(Number(port))
  })

  it.each(['0', 'true', '2'])('refuses REDIS_IS_CLUSTER=%j: qPanel runs on a cluster', (value) => {
    expect(() => readConfig({ ...valid(), REDIS_IS_CLUSTER: value })).toThrow(
      new ConfigError('REDIS_IS_CLUSTER must be 1: qPanel runs on a Redis cluster')
    )
  })

  it('checks the port before the cluster flag', () => {
    expect(() => readConfig({ ...valid(), PORT: 'x', REDIS_IS_CLUSTER: '0' })).toThrow('PORT must be')
  })
})
