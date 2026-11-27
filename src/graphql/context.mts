import type { CookieRequest } from '../auth/credentials.mts'

/**
 * What a resolver sees of the request: the Koa context, narrowed to what `refresh` uses. Structural, so that a test builds one
 * without Koa.
 */
export interface HttpContext extends CookieRequest {
  /** The client address: the socket's, or `X-Forwarded-For` when `TRUST_PROXY=1`. May be empty when the socket is gone. */
  ip: string
  request: {
    header: { cookie?: string | undefined; authorization?: string | undefined; 'user-agent'?: string | undefined }
  }
  /** `ctx.cookies`, which signs with `app.keys`: `refresh_token` and `refresh_token.sig` are written together. */
  cookies: { set(name: 'refresh_token', value: string, options: Record<string, unknown>): unknown }
}

/** The Apollo context of every request. */
export interface ResolverContext {
  http: HttpContext
}
