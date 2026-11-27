import { randomBytes } from 'node:crypto'

import { createCluster } from 'redis'

import { loadTestEnv, requireEnv } from './env.mts'

/**
 * The only Redis user the integration tests may connect as, and the only part of its keyspace they may touch. The ACL of
 * `qpanel_dev` already refuses every other key; these two constants are the second lock, so a wrong variable cannot point a
 * test run at another user or another prefix (CLAUDE.md of the workspace: integration tests add `test:`).
 */
const TEST_USER = 'qpanel_dev'
const TEST_PREFIX_ROOT = `${TEST_USER}:test:`

export type TestCluster = ReturnType<typeof createTestCluster>

function createTestCluster() {
  loadTestEnv()

  const username = requireEnv('REDIS_USERNAME')
  if (username !== TEST_USER) {
    throw new Error(`REDIS_USERNAME is not ${TEST_USER}: the integration tests connect as that user and as no other.`)
  }

  const url = (n: number) => `redis://${requireEnv(`REDIS_DB${String(n)}_HOST`)}:${requireEnv(`REDIS_DB${String(n)}_PORT`)}`

  return createCluster({
    rootNodes: [{ url: url(1) }, { url: url(2) }, { url: url(3) }],
    defaults: { username, password: requireEnv('REDIS_PASSWORD') }
  })
}

export interface RedisTestRun {
  /**
   * The cluster client, wrapped so that every key a command is issued against is remembered. The ACL of `qpanel_dev` has no
   * `SCAN` (and no `KEYS`), so a sweep by prefix is not available: the run deletes exactly the keys it saw or was told about.
   */
  cluster: TestCluster
  /** `qpanel_dev:test:<run id>:`, unique to this call. No other run, mutant or file ever reads or writes under it. */
  prefix: string
  /** Remembers keys the SERVICE wrote (the test's own client never issued a command on them), so `close()` deletes them too. */
  track(...keys: string[]): void
  /** Every key under `prefix` this run issued a command against or was told about, in no particular order. */
  touched(): string[]
  /** Deletes every key this run touched and closes the connection. */
  close(): Promise<void>
}

/**
 * Opens the cluster as `qpanel_dev` and gives this test file a prefix of its own.
 *
 * ⚠️ **Every call mints a new run id, and nothing under it is ever shared.** Stryker runs this file once per mutant, in as
 * many workers as it has, and a killed or timed-out worker never reaches `close()`. A fixed prefix would hand its leftovers to
 * the next mutant's run, where a stale counter or a left-over session can make a test fail for a reason that is not the
 * mutant: a dirty store inflates the mutation score once and hides a hole in the gate. With a unique prefix a leftover can
 * only ever be garbage nobody reads, and every key the helpers write has a TTL, so it goes away by itself.
 */
export async function openRedisTestRun(): Promise<RedisTestRun> {
  const cluster = createTestCluster()
  await cluster.connect()

  const prefix = `${TEST_PREFIX_ROOT}${Date.now().toString(36)}-${randomBytes(4).toString('hex')}:`
  const touched = new Set<string>()

  const track = (...keys: string[]) => {
    for (const key of keys) {
      // The second lock again: a key outside the run's prefix is never remembered, so it is never deleted.
      if (key.startsWith(prefix)) touched.add(key)
    }
  }

  const tracked = new Proxy(cluster, {
    get(target, property) {
      const member: unknown = Reflect.get(target, property)

      if (typeof member !== 'function') return member

      return (...args: unknown[]) => {
        const [first] = args
        if (typeof first === 'string') track(first)

        return (member as (...a: unknown[]) => unknown).apply(target, args)
      }
    }
  })

  return {
    cluster: tracked,
    prefix,
    track,
    touched: () => [...touched],
    close: async () => {
      await Promise.all([...touched].map((key) => cluster.del(key)))
      await cluster.close()
    }
  }
}
