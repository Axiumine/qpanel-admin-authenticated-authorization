import { throwInternalError } from '@axiumine/koa-utils/graphQL/throw/throwInternalError'
import { throwRefreshTokenExpiredOrDeleted } from '@axiumine/koa-utils/graphQL/throw/throwRefreshTokenExpiredOrDeleted'
import { throwTooManyRequestsError } from '@axiumine/koa-utils/graphQL/throw/throwTooManyRequestsError'
import type { Database } from '@axiumine/qpanel-common/db/schema'
import {
  RateLimitError,
  REFRESH_RACE_RETRY_CODE,
  RefreshRaceRetryError,
  RefreshRefusedError
} from '@axiumine/qpanel-common/session/errors'
import { GraphQLError } from 'graphql'
import type { Kysely } from 'kysely'

import { recordRefreshReuse, type RequestOrigin } from '../audit/refreshReuse.mts'
import type { Report } from '../report.mts'

export interface FailureDeps {
  db: Pick<Kysely<Database>, 'insertInto'>
  report: Report
}

/**
 * Turns whatever a refresh threw into the one GraphQL error the client sees, and throws it. The HTTP status rides in
 * `extensions.http.status`, which Apollo Server turns into the status line of the response, so the SPA acts on a status code
 * as it does with the blueprint: 412, 499 and 401 (no usable cookie) and 498 (the session is gone) end the session, 409 asks
 * for a retry, 429 backs off.
 *
 * - **A cookie problem** (`GraphQLError` from `@axiumine/koa-utils`) passes through as it is.
 * - **`RateLimitError`** is 429 and **`RefreshRaceRetryError`** is 409 with its `code`, which the SPA branches on: it sends the
 *   request again with the cookie the winning tab just set. Nothing was minted and nothing was revoked.
 * - **`RefreshRefusedError`** is 498 for all four of its reasons (missing, replayed, capReached, malformed): the answer is the
 *   same, so a replayer learns nothing from it. A **replay** is a security event and is audited first, **once per revoked family**
 *   (S-12): a consumed token can be replayed any number of times and only the first replay finds a session left to remove
 *   (`error.revoked`), so only that one writes a row into an append-only table; a write that fails is reported and never changes
 *   the answer, because the lineage is already revoked.
 * - **Anything else** is reported and answered as a generic 500: no message, no class, nothing about what broke.
 */
export async function failRefresh(error: unknown, deps: FailureDeps, origin: RequestOrigin): Promise<never> {
  if (error instanceof GraphQLError) throw error

  if (error instanceof RateLimitError) return throwTooManyRequestsError()

  if (error instanceof RefreshRaceRetryError) {
    throw new GraphQLError('Conflict', {
      extensions: { code: REFRESH_RACE_RETRY_CODE, http: { status: 409 }, description: 'Refresh in progress, retry.' }
    })
  }

  if (error instanceof RefreshRefusedError) {
    if (error.reason === 'replayed' && error.familyId !== undefined && error.revoked) {
      try {
        await recordRefreshReuse(deps.db, { familyId: error.familyId, adminId: error.adminId }, origin)
      } catch (auditError) {
        deps.report(auditError, 'refresh_reuse_detected could not be written to audit_event')
      }
    }

    return throwRefreshTokenExpiredOrDeleted()
  }

  deps.report(error, 'refresh failed')

  return throwInternalError()
}
