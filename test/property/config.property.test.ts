// Property-based tests of the environment as the service reads it: a configuration or a refusal, and a refusal never quotes a
// value. Left out of the mutation run on purpose (vitest.mutation.config.mts).
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { type Config, ConfigError, readConfig, REQUIRED_ENV_VARS } from '../../src/config.mts'

// Long random hex, so that finding one in a message can only mean it was quoted.
const secret = fc.stringMatching(/^[0-9a-f]{24}$/)

const odd = fc.oneof(
  fc.constantFrom('', '0', '1', '4142', '65535', '65536', '-1', ' 80', '80\n', '0x50', '1e3', '８０', 'true'),
  secret,
  fc.string({ unit: 'binary', maxLength: 12 })
)
const names = fc.constantFrom<string>(...REQUIRED_ENV_VARS, 'NODE_ENV', 'TRUST_PROXY', 'DSN')

// Everything set to something that passes, then some of it replaced or taken away.
const environment = fc
  .tuple(secret, fc.dictionary(names, fc.option(odd, { nil: undefined }), { maxKeys: 4 }))
  .map(([mark, changes]): NodeJS.ProcessEnv => ({
    ...Object.fromEntries(REQUIRED_ENV_VARS.map((name) => [name, `${name.length.toString(16)}${mark}`])),
    PORT: '4142',
    REDIS_IS_CLUSTER: '1',
    ...changes
  }))

describe('readConfig, for any environment', () => {
  it('answers a usable port, or throws a ConfigError that quotes no value', async () => {
    await fc.assert(
      fc.property(environment, (env) => {
        let config: Config
        try {
          config = readConfig(env)
        } catch (error) {
          expect(error).toBeInstanceOf(ConfigError)
          for (const value of Object.values(env)) {
            if (value !== undefined && value.length >= 24) expect((error as Error).message).not.toContain(value)
          }
          return
        }

        expect(Number.isInteger(config.port) && config.port >= 0 && config.port <= 65_535).toBe(true)
        expect(REQUIRED_ENV_VARS.filter((name) => !env[name])).toEqual([])
        expect(config.trustProxy).toBe(env['TRUST_PROXY'] === '1')
      })
    )
  })
})
