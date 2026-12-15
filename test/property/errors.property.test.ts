// Property-based tests of what a failed refresh tells the client: one answer, whatever the reason. Left out of the mutation
// run on purpose (vitest.mutation.config.mts).
import { type RefreshRefusal, RefreshRefusedError } from '@axiumine/qpanel-common/session/errors'
import fc from 'fast-check'
import { GraphQLError } from 'graphql'
import { describe, expect, it, vi } from 'vitest'

import { failRefresh, type FailureDeps } from '../../src/graphql/errors.mts'
import { createFakeDatabase } from '../support/fakeDatabase.mts'

// Long random hex, which can be in an answer only if it was copied there.
const secret = fc.stringMatching(/^[0-9a-f]{24}$/)
const text = fc.string({ unit: 'binary', maxLength: 60 })

/** What `failRefresh` threw, as the client would read it. */
async function answerTo(error: unknown, deps: FailureDeps, origin = { ip: '', userAgent: '' }): Promise<string> {
  const thrown: unknown = await failRefresh(error, deps, origin).catch((reason: unknown) => reason)

  expect(thrown).toBeInstanceOf(GraphQLError)

  return JSON.stringify((thrown as GraphQLError).toJSON())
}

function setup(insert: () => unknown[] = () => []) {
  const report = vi.fn()

  return { deps: { db: createFakeDatabase(insert).db, report }, report }
}

describe('a refused refresh token', () => {
  const refusal = fc.record({
    reason: fc.constantFrom<RefreshRefusal>('missing', 'replayed', 'capReached', 'malformed'),
    familyId: fc.option(fc.oneof(fc.uuid(), text), { nil: undefined }),
    adminId: fc.option(text, { nil: undefined }),
    revoked: fc.boolean()
  })

  // A replayer must not learn that the replay was noticed, nor why a token no longer works.
  it('gets the same 498 for every reason, whether or not the audit row could be written', async () => {
    const expected = await answerTo(new RefreshRefusedError('missing'), setup().deps)
    expect(expected).toContain('498')

    await fc.assert(
      fc.asyncProperty(
        refusal,
        text,
        text,
        fc.boolean(),
        async ({ reason, familyId, adminId, revoked }, ip, userAgent, fails) => {
          const { deps } = setup(() => {
            if (fails) throw new Error('insert refused')
            return []
          })

          const answer = await answerTo(new RefreshRefusedError(reason, familyId, adminId, revoked), deps, { ip, userAgent })

          expect(answer).toBe(expected)
        }
      )
    )
  })
})

describe('any other failure', () => {
  const failure = secret.chain((hidden) =>
    fc.record({
      hidden: fc.constant(hidden),
      error: fc.oneof(
        fc.constant(hidden),
        fc.constant(new Error(`connect failed: ${hidden}`)),
        fc.constant(Object.assign(new TypeError(hidden), { code: hidden, reason: 'replayed', familyId: hidden })),
        fc.anything().map((anything) => ({ anything, message: hidden }))
      )
    })
  )

  it('gets one generic 500 that holds nothing of it, and is reported once', async () => {
    const expected = await answerTo(new Error('baseline'), setup().deps)
    expect(expected).toContain('500')

    await fc.assert(
      fc.asyncProperty(failure, async ({ hidden, error }) => {
        const { deps, report } = setup()

        const answer = await answerTo(error, deps)

        expect(answer).toBe(expected)
        expect(answer).not.toContain(hidden)
        expect(report).toHaveBeenCalledExactlyOnceWith(error, 'refresh failed')
      })
    )
  })
})
