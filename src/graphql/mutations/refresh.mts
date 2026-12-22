import type { Database } from '@axiumine/qpanel-common/db/schema'
import type { SigningKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import { resolveRefreshSession, rotateSession } from '@axiumine/qpanel-common/session/lifecycle'
import { sessionCapRemainingSeconds } from '@axiumine/qpanel-common/session/lifetime'
import type { SessionStore } from '@axiumine/qpanel-common/session/sessionData'
import { GraphQLNonNull } from 'graphql'
import type Keygrip from 'keygrip'
import type { Kysely } from 'kysely'

import { type ReadClaims } from '../../auth/adminClaims.mts'
import { readPresentedAccessToken, readRefreshToken } from '../../auth/credentials.mts'
import { type CookieContext, setRefreshCookie } from '../../auth/refreshCookie.mts'
import type { Report } from '../../report.mts'
import type { ResolverContext } from '../context.mts'
import { failRefresh } from '../errors.mts'
import { RefreshType } from '../types/RefreshType.mts'

/** What `refresh` needs from the process. Everything is injected, so a test hands it fakes where the real thing cannot fail on demand. */
export interface RefreshDeps {
  redis: SessionStore
  keys: SigningKeyspace
  /** The cookie-signing key set the app signs with: every key of the record, newest first. */
  keygrip: Keygrip
  readClaims: ReadClaims
  db: Kysely<Database>
  report: Report
}

export interface RefreshResult {
  status: true
  /** The bare uuid; the SPA sends it as `Bearer access:<uuid>`. */
  accessToken: string
}

/**
 * The `refresh` resolver: verifies the signed cookie, resolves the session it names, rotates it and sets the new cookie.
 *
 * **It all happens here and not in a Koa middleware**, which is what the blueprint's service does for the first half. A
 * middleware that resolves the session runs for every request that reaches the endpoint, a malformed document or a query
 * included, and resolving *claims the rotation* (a 10-second marker in Redis): a request that never reaches this resolver
 * would make the real refresh, a moment later, lose the race. Here the document has been parsed, validated and found to be a
 * `refresh` before anything is read.
 *
 * - The one-shot rotation, the 10-second grace window, the reuse detection, the two rate limits and the session cap are all
 *   `qpanel-common`'s (`resolveRefreshSession`, `rotateSession`); nothing here re-implements them.
 * - **The cap is never extended**: the lineage (`originalLogin`, `sessionCapDays`) is carried through every rotation, and the
 *   new cookie's `maxAge` is what is left of that cap, so a browser drops it when the session ends.
 * - `presentedAccessToken` is the access token the call arrived with, so that the rotation can retire it. A page reload
 *   has none, which is the ordinary case.
 */
export function createRefreshResolver(deps: RefreshDeps) {
  return async (_parent: unknown, _args: unknown, { http }: ResolverContext): Promise<RefreshResult> => {
    try {
      const refreshToken = readRefreshToken(http, deps.keygrip)
      const session = await resolveRefreshSession(deps.redis, deps.keys, { refreshToken, readClaims: deps.readClaims })
      const next = await rotateSession(deps.redis, deps.keys, {
        session,
        presentedAccessToken: readPresentedAccessToken(http.request.header.authorization)
      })

      setRefreshCookie(
        http as unknown as CookieContext,
        next.refreshToken,
        sessionCapRemainingSeconds(session.originalLogin, session.sessionCapDays, Date.now()) * 1000
      )

      return { status: true, accessToken: next.accessToken }
    } catch (error) {
      return failRefresh(error, deps, { ip: http.ip, userAgent: http.request.header['user-agent'] })
    }
  }
}

export function createRefreshMutation(deps: RefreshDeps) {
  return {
    description: 'Rotates the refresh cookie and answers a new access token.',
    type: new GraphQLNonNull(RefreshType),
    resolve: createRefreshResolver(deps)
  }
}
