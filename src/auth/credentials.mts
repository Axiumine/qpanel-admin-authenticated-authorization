import type { IContextRefresh } from '@axiumine/koa-utils/graphQL/schema/context/IContextRefresh'
import { verifySignedRefreshToken } from '@axiumine/koa-utils/koa/middleware/authenticatedAuthorizationHandler/verifySignedRefreshToken'
import type Keygrip from 'keygrip'

/** What the cookie reader needs of a Koa context: the `Cookie` header, and nothing else. */
export interface CookieRequest {
  request: { header?: { cookie?: string | undefined } | undefined }
}

/**
 * The refresh token of the signed cookie pair `refresh_token` + `refresh_token.sig`, as `refresh:<uuid>`: the form every key
 * is derived from. `@axiumine/koa-utils` does the work, and it is used as is (qpanel-common README, §Sessions): it answers
 * 412 for a request with no `Cookie` header, 499 for a missing cookie or a missing signature and 401 for a signature that no
 * key of the set produced. The signature is checked against **every** key of the Keygrip set, newest first, so a cookie
 * signed before a rotation still verifies.
 *
 * ⚠️ `keys` is the set the app signs with. The caller passes the app's current one on every request, never a copy made at
 * boot, so that the verifier and the signer cannot drift apart.
 */
export function readRefreshToken(ctx: CookieRequest, keys: Keygrip): string {
  // `IContextRefresh` is shaped for koa-utils' own Mongo-era session type; only `request.header.cookie` is read.
  return verifySignedRefreshToken(ctx as unknown as IContextRefresh, keys)
}

/**
 * `access:<uuid>` out of `Authorization: Bearer access:<uuid>`, or `undefined` for a missing header and for anything that is
 * not exactly that. ⚠️ Strict on purpose: the value is hashed into a key that the rotation then deletes, so a header that
 * is not an access token must never name a key (`Bearer refresh:<uuid>` would retire somebody's refresh session).
 * `String(undefined)` is `'undefined'`, which no pattern here matches: no branch for a missing header, so no mutant to tell apart.
 */
export function readPresentedAccessToken(authorization: string | undefined): string | undefined {
  return /^Bearer (access:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(String(authorization))?.[1]
}
